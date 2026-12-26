/**
 * Service instantiation and wiring for the orchestrator.
 *
 * `buildOrchestratorServices` assembles every long-lived singleton
 * (persistence, token service, worktree manager, isolation stack, auth
 * registries, validators, dispatcher, heartbeat) and returns them to
 * `start.ts`, which hands the result to `main()`.
 *
 * Splitting this out keeps `start.ts` a thin sequential bootstrap.
 */

import { join } from 'node:path';
import type { Logger } from 'pino';
import Docker from 'dockerode';
import { IntexuraOSError } from '@intexuraos/common-core';

import { StatePersistence } from '../services/state-persistence.js';
import { TaskDispatcher } from '../services/task-dispatcher.js';
import { GitHubTokenService } from '../github/token-service.js';
import { WebhookClient } from '../services/webhook-client.js';
import { StatusUpdateClient } from '../services/status-update-client.js';
import { WorktreeManager } from '../services/worktree-manager.js';
import { LogForwarder } from '../services/log-forwarder.js';
import { createHeartbeatManager, type HeartbeatManager } from '../heartbeat.js';
import {
  createIsolationProvider,
  TokenRefresher,
  type IsolationProvider,
  type WorkerSecrets,
} from '../services/isolation/index.js';
import { CredentialMonitor } from '../services/isolation/credential-monitor.js';
import { CredentialRefresher } from '../services/isolation/credential-refresher.js';
import {
  ClaudeAuthManager,
  CodexAuthManager,
  CodexAuthRefresher,
  WorkerAuthRegistry,
} from '../services/worker-auth/index.js';
import { WorkerTypePolicy } from '../services/worker-type-policy.js';
import { ApiKeyValidator } from '../services/api-key-validator.js';
import type { OrchestratorConfig } from '../types/config.js';
import type { CompletionControlConfig, IsolationConfig } from '../services/task-dispatcher.js';
import { ResumeSummaryExtractor, getVerifierTaskId } from '../services/completion-verifier.js';
import { TurnMetricsCollector } from '../services/turn-metrics-collector.js';
import {
  OrchestratorAgentComplianceValidator,
  getValidatorTaskId,
} from '../services/agent-compliance-validator.js';
import {
  parseValidationModels,
  buildValidationClients,
} from '../services/validation-model-clients.js';
import { createMetricsClient, type MetricsClient } from '../metrics.js';
import type { BootstrapEnvConfig } from './env-config.js';
import { logWorkerAuthStartupStatus } from './api-key-validator.js';
import { reconcileRepoGitIdentity } from './git-identity.js';
import { ensureDirectoryExists } from './fs-utils.js';
import type { ProviderApiKeyHealth } from '../types/api.js';
import { SKIP_SENTRY_KEY } from '@intexuraos/infra-sentry';
import { withTimeout } from '../with-timeout.js';
import { IMAGE_PULL_TIMEOUT_MS } from '../services/task-dispatcher/retry-logic.js';

const DOCKER_NETWORK_NAME = 'code-worker-net';
const TOKEN_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const CREDENTIAL_RELOAD_INTERVAL_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;

export interface WiringInputs {
  env: BootstrapEnvConfig;
  config: OrchestratorConfig;
  logger: Logger;
  orchestratorDir: string;
  repoPath: string;
  /** Resolved git user name for worker containers (env override ∥ host git). */
  gitUserName: string | undefined; // @allow-undefined-type -- pre-existing tri-state: undefined means "no override and no host config", which the wiring branches on explicitly
  /** Resolved git user email for worker containers. */
  gitUserEmail: string | undefined; // @allow-undefined-type -- pre-existing tri-state: undefined means "no override and no host config", which the wiring branches on explicitly
}

export interface WiredServices {
  statePersistence: StatePersistence;
  tokenService: GitHubTokenService;
  webhookClient: WebhookClient;
  dispatcher: TaskDispatcher;
  heartbeatManager: HeartbeatManager;
  workerAuthRegistry: WorkerAuthRegistry;
  workerTypePolicy: WorkerTypePolicy;
  isolationProvider: IsolationProvider;
  providerApiKeys: Record<string, ProviderApiKeyHealth>;
}

export function resolveSettingsLocalTemplatePath(repoPath: string): string {
  return join(repoPath, 'docker', 'code-worker', 'config-defaults', 'settings.local.json');
}

export function createWorkerAuthImageResolver(
  isolationProvider: IsolationProvider
): () => Promise<string> {
  let pendingPull: Promise<string> | undefined;
  return async () => {
    if (isolationProvider.pullImage === undefined) {
      throw new Error('Worker auth refresh requires worker image pulling');
    }
    pendingPull ??= isolationProvider.pullImage('worker-auth-refresh').finally(() => {
      pendingPull = undefined;
    });
    // A caller deadline does not cancel Docker. Keep the shared pull until the
    // underlying operation settles so later watchdog ticks cannot duplicate it.
    return await withTimeout(
      pendingPull,
      IMAGE_PULL_TIMEOUT_MS,
      `Worker auth image pull timed out after ${String(IMAGE_PULL_TIMEOUT_MS / 1000)}s`
    );
  };
}

export function buildTaskDispatcherWorkerSecrets(
  env: BootstrapEnvConfig,
  anthropicApiKey: string
): WorkerSecrets {
  return {
    ANTHROPIC_API_KEY: anthropicApiKey,
    LINEAR_API_KEY: env.linearApiKey,
    ERROR_HUB_HOST: env.errorHubHost,
    OPENROUTER_API_KEY: env.openRouterApiKey,
  };
}

export function buildWorkerAuthRegistry(
  policy: WorkerTypePolicy,
  inputs: {
    sharedCredsPath: string;
    sharedCodexAuthPath: string;
    docker: Docker;
    resolveRefreshImage: () => Promise<string>;
  },
  logger: Logger
): WorkerAuthRegistry {
  const { sharedCredsPath, sharedCodexAuthPath, docker, resolveRefreshImage } = inputs;
  const credentialMonitor = new CredentialMonitor(
    {
      credentialsPath: join(sharedCredsPath, '.credentials.json'),
      reloadIntervalMs: CREDENTIAL_RELOAD_INTERVAL_MS,
    },
    logger
  );
  const credentialRefresher = new CredentialRefresher(
    { sharedCredsPath, resolveImage: resolveRefreshImage, networkName: DOCKER_NETWORK_NAME },
    docker,
    logger
  );
  const codexAuthRefresher = new CodexAuthRefresher(
    {
      sharedAuthPath: sharedCodexAuthPath,
      resolveImage: resolveRefreshImage,
      networkName: DOCKER_NETWORK_NAME,
    },
    docker,
    logger
  );

  const registry = new WorkerAuthRegistry(
    [
      new ClaudeAuthManager(credentialMonitor, credentialRefresher),
      new CodexAuthManager(
        {
          authPath: join(sharedCodexAuthPath, 'auth.json'),
          reloadIntervalMs: CREDENTIAL_RELOAD_INTERVAL_MS,
          refresher: codexAuthRefresher,
        },
        logger
      ),
    ],
    policy.snapshot().enabledWorkerTypes
  );
  policy.onChange(async ({ enabledWorkerTypes }) => {
    await registry.setEnabledWorkerTypes(enabledWorkerTypes);
  });
  registry.loadCredentials();
  registry.startMonitoring();
  logWorkerAuthStartupStatus(registry, logger);
  return registry;
}

/**
 * Builds every long-lived service the orchestrator needs and wires them
 * together. Does NOT start listeners — the caller invokes `main()` and
 * any interval loops after the returned struct is received.
 */
/* v8 ignore start -- module-init: bootstrap-only service graph wiring cannot be unit-tested without real Docker, worker-auth subsystem, and LLM clients; exercised indirectly by the orchestrator runtime @preserve */
export async function buildOrchestratorServices(inputs: WiringInputs): Promise<WiredServices> {
  const { env, config, logger, orchestratorDir, repoPath, gitUserName, gitUserEmail } = inputs;
  const workerTypePolicy = await WorkerTypePolicy.load(join(orchestratorDir, 'worker-types.json'));

  const statePersistence = new StatePersistence(config.stateFilePath, logger);

  const tokenService = new GitHubTokenService(
    config.githubAppId,
    config.githubAppPrivateKeyPath,
    config.githubInstallationId,
    join(orchestratorDir, 'github-token')
  );

  const webhookClient = new WebhookClient(statePersistence, logger, config.internalAuthToken);

  const statusUpdateClient = new StatusUpdateClient({
    codeAgentUrl: config.codeAgentUrl,
    orchestratorSecret: config.orchestratorSecret,
    internalAuthToken: config.internalAuthToken,
    logger,
  });

  const worktreeManager = new WorktreeManager(
    {
      repositoryPath: repoPath,
      worktreeBasePath: config.worktreeBasePath,
      settingsLocalTemplatePath: resolveSettingsLocalTemplatePath(repoPath),
    },
    logger
  );

  const logForwarder = new LogForwarder(
    {
      logBasePath: config.logBasePath,
      codeAgentUrl: config.codeAgentUrl,
      orchestratorSecret: config.orchestratorSecret,
      internalAuthToken: config.internalAuthToken,
    },
    logger
  );

  logger.info({ gitUserName, gitUserEmail }, 'Git identity for worker containers');

  const repoIdentity = reconcileRepoGitIdentity(repoPath, { gitUserName, gitUserEmail });
  if (
    (repoIdentity.repoUserName !== undefined || repoIdentity.repoUserEmail !== undefined) &&
    !repoIdentity.appliedName &&
    !repoIdentity.appliedEmail
  ) {
    logger.warn(
      {
        repoUserName: repoIdentity.repoUserName,
        repoUserEmail: repoIdentity.repoUserEmail,
        [SKIP_SENTRY_KEY]: true,
      },
      'Repository has local git user config — this OVERRIDES the identity passed to containers. ' +
        'No resolved worker identity was available to reconcile it automatically.'
    );
  } else if (repoIdentity.appliedName || repoIdentity.appliedEmail) {
    logger.info(
      {
        previousRepoUserName: repoIdentity.repoUserName,
        previousRepoUserEmail: repoIdentity.repoUserEmail,
        appliedName: repoIdentity.appliedName,
        appliedEmail: repoIdentity.appliedEmail,
      },
      'Repository git identity reconciled to worker identity'
    );
  }
  const effectiveName = repoIdentity.effectiveName ?? 'NOT SET';
  const effectiveEmail = repoIdentity.effectiveEmail ?? 'NOT SET';
  logger.info({ effectiveName, effectiveEmail }, 'Effective git identity for commits');

  const { secretsBasePath } = config;
  if (env.keepContainersAlive) {
    logger.info({}, 'Debug mode: containers will be kept alive after task completion');
  }
  const workerForensicsBasePath = env.workerForensicsBasePath ?? join(orchestratorDir, 'forensics');
  if (env.workerForensicsMode) {
    ensureDirectoryExists(workerForensicsBasePath);
    logger.warn(
      { workerForensicsBasePath },
      'Code worker forensics mode enabled (core dumps, exec stream persistence, crash snapshots)'
    );
  }
  const sharedCredsPath = join(orchestratorDir, 'claude-creds');
  const sharedCodexAuthPath = join(orchestratorDir, 'codex-auth');
  ensureDirectoryExists(sharedCredsPath);
  ensureDirectoryExists(sharedCodexAuthPath);

  const isolationProvider = await createIsolationProvider(
    {
      secretsBasePath,
      gcpSaKeyPath: env.gcpSaKeyPath,
      keepContainersAlive: env.keepContainersAlive,
      imageName: env.workerImage,
      ...(env.errorHubTokenFile !== undefined && { errorHubTokenFile: env.errorHubTokenFile }),
      ...(env.errorHubConnectAddress !== undefined && {
        errorHubConnectAddress: env.errorHubConnectAddress,
      }),
      sharedCredsPath,
      sharedCodexAuthPath,
      forensicsMode: env.workerForensicsMode,
      forensicsBasePath: workerForensicsBasePath,
      ...(gitUserName !== undefined ? { gitUserName } : {}),
      ...(gitUserEmail !== undefined ? { gitUserEmail } : {}),
    },
    logger
  );
  const tokenRefresher = new TokenRefresher(
    {
      secretsBasePath,
      githubAppId: config.githubAppId,
      githubAppPrivateKeyPath: config.githubAppPrivateKeyPath,
      githubInstallationId: config.githubInstallationId,
      refreshIntervalMs: TOKEN_REFRESH_INTERVAL_MS,
    },
    logger
  );

  const workerAuthRegistry = buildWorkerAuthRegistry(
    workerTypePolicy,
    {
      sharedCredsPath,
      sharedCodexAuthPath,
      docker: new Docker({ socketPath: '/var/run/docker.sock' }),
      resolveRefreshImage: createWorkerAuthImageResolver(isolationProvider),
    },
    logger
  );
  const apiKeySecrets: WorkerSecrets = {
    ...buildTaskDispatcherWorkerSecrets(env, ''),
    get ANTHROPIC_API_KEY(): string {
      return workerAuthRegistry.getCurrentAccessToken('claude') ?? '';
    },
  };

  const providerApiKeys: Record<string, ProviderApiKeyHealth> = {
    OPENROUTER_API_KEY: { configured: env.openRouterApiKey.trim() !== '' },
  };

  const apiKeyValidator = new ApiKeyValidator(apiKeySecrets, logger);

  const isolationConfig: IsolationConfig = {
    provider: isolationProvider,
    tokenRefresher,
    apiKeyValidator,
    workerAuthRegistry,
    workerTypePolicy,
    getSecrets: () => apiKeySecrets,
    gcpSaKeyPath: env.gcpSaKeyPath,
    githubAppKeyPath: config.githubAppPrivateKeyPath,
  };

  const validationModels = parseValidationModels(env.validationModels);

  const sharedValidationConfig = {
    models: validationModels,
    openRouterApiKey: env.openRouterApiKey,
    usageWebhookUrl: env.usageWebhookUrl,
    orchestratorSecret: config.orchestratorSecret,
    internalAuthToken: config.internalAuthToken,
    logger,
  };

  const validationClients = buildValidationClients({
    ...sharedValidationConfig,
    getCorrelationTaskId: getVerifierTaskId,
  });
  const validatorClients = buildValidationClients({
    ...sharedValidationConfig,
    getCorrelationTaskId: getValidatorTaskId,
  });

  const primaryEntry = validationClients[0];
  if (primaryEntry === undefined) {
    throw new IntexuraOSError(
      'MISCONFIGURED',
      'INTEXURAOS_ORCHESTRATOR_VALIDATION_MODELS produced no clients'
    );
  }

  const primaryModelName = primaryEntry.modelName;
  // [INT-1470] The completion verifier is a pure sync function; only the
  // resume-summary helper is LLM-backed and injected here.
  const resumeSummaryExtractor = new ResumeSummaryExtractor(logger, {
    primaryClient: primaryEntry.client,
    fallbackClients: validationClients.slice(1).map((e) => e.client),
    primaryModelName,
    fallbackModelNames: validationClients.slice(1).map((e) => e.modelName),
  });

  const completionControl: CompletionControlConfig = {
    maxAttempts: env.completionMaxAttempts,
    resumeSummaryExtractor,
    preserveWorkerContainers: env.preserveWorkerContainers,
  };

  logger.info(
    {
      completionMaxAttempts: completionControl.maxAttempts,
      preserveWorkerContainers: env.preserveWorkerContainers,
      workerImage: env.workerImage,
      resumeSummaryExtractor: resumeSummaryExtractor.describe(),
      validationModels: validationModels.map((m) => m.modelId),
    },
    'Completion verification configuration (deterministic parser + resume-summary LLM)'
  );

  const turnMetricsCollector = new TurnMetricsCollector(
    {
      codeAgentUrl: config.codeAgentUrl,
      orchestratorSecret: config.orchestratorSecret,
      internalAuthToken: config.internalAuthToken,
      secretsBasePath,
      sharedCredsPath,
    },
    logger
  );

  logger.info(
    {
      validationModels: validationModels.map((m) => m.modelId),
      hasOpenRouterApiKey: env.openRouterApiKey.length > 0,
    },
    'Agent compliance validator configuration'
  );

  const agentComplianceValidator = new OrchestratorAgentComplianceValidator(logger, {
    clients: validatorClients.map((e) => e.client),
    primaryModelName,
    modelNames: validatorClients.map((e) => e.modelName),
    codeAgentUrl: config.codeAgentUrl,
    usageWebhookUrl: env.usageWebhookUrl,
    orchestratorSecret: config.orchestratorSecret,
    internalAuthToken: config.internalAuthToken,
  });

  const metricsClient: MetricsClient = createMetricsClient({
    projectId: env.projectId,
    serviceName: 'orchestrator',
    logger,
  });

  const dispatcher = new TaskDispatcher(
    config,
    statePersistence,
    worktreeManager,
    logForwarder,
    webhookClient,
    statusUpdateClient,
    tokenService,
    logger,
    isolationConfig,
    completionControl,
    turnMetricsCollector,
    agentComplianceValidator,
    metricsClient
  );

  const heartbeatManager = createHeartbeatManager(
    {
      codeAgentUrl: config.codeAgentUrl,
      orchestratorSecret: config.orchestratorSecret,
      intervalMs: HEARTBEAT_INTERVAL_MS,
      getRunningTasks: () => dispatcher.getRunningTaskIds(),
    },
    logger
  );

  return {
    statePersistence,
    tokenService,
    webhookClient,
    dispatcher,
    heartbeatManager,
    workerAuthRegistry,
    workerTypePolicy,
    isolationProvider,
    providerApiKeys,
  };
}
/* v8 ignore stop @preserve */

export const CREDENTIAL_REFRESH_BUFFER_MS = 5 * 60 * 1000;
export const CREDENTIAL_REFRESH_TICK_MS = 60_000;

/**
 * Single tick of the credential-refresh loop. Extracted from
 * {@link startCredentialRefreshLoop} so it can be unit-tested without
 * real timers.
 *
 * Behavior:
 *   - If any worker is currently running, refresh is deferred (logs a
 *     debug line when auth is near expiry so operators can correlate).
 *   - Otherwise, for each provider that is expiring soon, trigger an
 *     async refresh and log any failure.
 */
export function runCredentialRefreshTick(
  workerAuthRegistry: WorkerAuthRegistry,
  getRunningTaskIds: () => readonly string[],
  logger: Logger
): boolean {
  const runningTasks = getRunningTaskIds();
  if (runningTasks.length > 0) {
    if (
      workerAuthRegistry.isExpiringSoon('claude', CREDENTIAL_REFRESH_BUFFER_MS) ||
      workerAuthRegistry.isExpiringSoon('codex', CREDENTIAL_REFRESH_BUFFER_MS)
    ) {
      logger.debug(
        { runningCount: runningTasks.length },
        'Worker auth expiring soon but workers running — refresh deferred'
      );
    }
    return false;
  }

  for (const provider of ['claude', 'codex'] as const) {
    if (!workerAuthRegistry.isExpiringSoon(provider, CREDENTIAL_REFRESH_BUFFER_MS)) {
      continue;
    }

    logger.info({ provider }, 'Worker auth expiring soon, no active workers — triggering refresh');
    void workerAuthRegistry.refresh(provider).catch((err: unknown) => {
      logger.error({ provider, error: err }, 'Worker auth refresh failed');
    });
  }
  return true;
}

/**
 * Starts a 60-second credential-refresh watchdog. The tick behavior is
 * delegated to {@link runCredentialRefreshTick} (unit-tested separately).
 *
 * Returns the interval handle so callers can `clearInterval` in tests.
 */
export function startCredentialRefreshLoop(
  workerAuthRegistry: WorkerAuthRegistry,
  getRunningTaskIds: () => readonly string[],
  logger: Logger,
  watchdog: { idleTicks: number }
): NodeJS.Timeout {
  return setInterval(() => {
    if (runCredentialRefreshTick(workerAuthRegistry, getRunningTaskIds, logger)) {
      watchdog.idleTicks += 1;
    }
  }, CREDENTIAL_REFRESH_TICK_MS);
}
