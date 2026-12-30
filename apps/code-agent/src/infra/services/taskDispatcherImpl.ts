/**
 * Task dispatcher implementation.
 *
 * Dispatches code tasks to available workers with HMAC-signed requests.
 */

import { err, getErrorMessage, ok, type Result } from '@intexuraos/common-core';
import { performHttpFetch } from '@intexuraos/common-http';
import { SKIP_SENTRY_KEY } from '@intexuraos/infra-sentry';
import { isCodeTaskWorkerTypePolicy } from '@intexuraos/code-task-domain';
import type { AgentType, WorkerType } from '../../domain/models/codeTask.js';
import type { SentryIssueTaskContext } from '../../domain/models/sentryIssueEvent.js';
import type {
  DispatchError,
  DispatchRequest,
  DispatchResult,
  WorkerCancellationCredentials,
  ExecutionMemoryPromptContext,
  TaskMessageWorkerCredentials,
} from '../../domain/services/taskDispatcher.js';
import type { TaskDispatcherDeps, TaskDispatcherService } from '../../domain/services/taskDispatcher.js';
import type { WorkerHealthProbe } from '../../domain/ports/workerHealthProbe.js';
import type { WorkerConfig as WorkerSettingsConfig, WorkerHealthState } from '../../domain/models/workerSettings.js';
import {
  classifyCodeTaskDispatchability,
  excludesWorkerType,
  healthDiagnostics,
  type ClassifyCodeTaskDispatchabilityInput,
  type CodeTaskDispatchability,
} from '../../domain/services/codeTaskDispatchBlockers.js';
import { isTerminalDispatchBlockerReason } from '../../domain/services/codeTaskDispatchProblems.js';
import { signTaskAccess, taskAudience, TASK_ACCESS_HEADER } from '@intexuraos/code-task-domain/task-access';
import { signDispatchRequest, generateNonce } from './hmacSigning.js';

type DispatchBlocker = Extract<CodeTaskDispatchability, { dispatchable: false }>;

function dispatchErrorFromBlocker(blocker: DispatchBlocker): DispatchError {
  const code = blocker.reason === 'workers_at_capacity' ? 'at_capacity'
    : blocker.reason === 'worker_type_disabled' ? 'worker_type_disabled'
    : 'worker_unavailable';
  return { code, message: blocker.message, blocker };
}

function workerTypeRefusalMessage(status: number, body: string): string | undefined {
  if (status !== 409) return undefined;
  try {
    const parsed = JSON.parse(body) as { code?: unknown; error?: unknown } | null;
    if (parsed?.code === 'worker_type_disabled' && typeof parsed.error === 'string' && parsed.error.length > 0) {
      return parsed.error;
    }
  } catch {
    // A malformed conflict response does not prove the worker refused the type.
  }
  return undefined;
}

/**
 * Check if an HTTP status code is a retryable infrastructure error.
 * Includes standard gateway errors (502/503/504) and Cloudflare-specific errors (520-530).
 */
function isRetryableInfraStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504
    || (status >= 520 && status <= 530);
}

/**
 * A gateway response after POST cannot prove whether the worker accepted the task.
 * Retrying on another worker can therefore execute one task twice. HTTP 503 remains
 * the explicit capacity contract and is safe to fall through to the next worker.
 */
function isAmbiguousDispatchStatus(status: number): boolean {
  return status >= 500 && status <= 599 && status !== 503;
}

/** Extract human-readable error message from a response body (may be JSON `{"error":"..."}` or plain text). */
function extractErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: string };
    if (typeof parsed.error === 'string') {
      return parsed.error;
    }
  } catch {
    // Not JSON — use as-is
  }
  return text;
}

/**
 * Worker task request body sent to worker orchestrator.
 */
interface WorkerTaskRequest {
  taskId: string;
  prompt: string;
  systemPromptHash: string;
  repository: string;
  baseBranch: string;
  workerType: WorkerType;
  webhookUrl: string;
  webhookSecret: string;
  /** Labels from the validated Linear issue */
  linearIssueLabels: string[];
  /** Whether the issue has child issues */
  hasChildren: boolean;
  linearIssueId?: string;
  traceId?: string;
  retriedFrom?: string;
  agentType?: AgentType;
  sentryIssue?: SentryIssueTaskContext;
  executionMemoryContext?: ExecutionMemoryPromptContext;
  trackingCommentId?: string;
  prNumber?: number;
  continuationPrNumber?: number;
  continuationPrBranch?: string;
  reviewTypes?: string[];
  /** Custom per-task timeout in hours (1–12). INT-1585. */
  timeoutHours?: number;
}

/**
 * Worker task response.
 */
interface WorkerTaskResponse {
  status: 'accepted' | 'rejected';
  reason?: string;
}

function isWorkerTaskResponse(value: unknown): value is WorkerTaskResponse {
  if (typeof value !== 'object' || value === null) return false;
  const status = (value as { status?: unknown }).status;
  return status === 'accepted' || status === 'rejected';
}

/**
 * Task dispatcher implementation with worker fallback.
 *
 * Credentials are per-request, not stored in the instance.
 * This enables user isolation - each dispatch uses the requesting user's credentials.
 */
class TaskDispatcherImpl implements TaskDispatcherService {
  private readonly logger: TaskDispatcherDeps['logger'];
  private readonly workerHealthProbe: WorkerHealthProbe;

  constructor(private readonly deps: TaskDispatcherDeps) {
    this.logger = deps.logger;
    this.workerHealthProbe = deps.workerHealthProbe;
  }

  async dispatch(request: DispatchRequest): Promise<Result<DispatchResult, DispatchError>> {
    this.logger.info({ taskId: request.taskId }, 'Dispatching task to worker');

    // Build request body (field order must match DispatchRequest for consistent HMAC)
    const taskRequest: WorkerTaskRequest = {
      taskId: request.taskId,
      prompt: request.prompt,
      systemPromptHash: request.systemPromptHash,
      repository: request.repository,
      baseBranch: request.baseBranch,
      workerType: request.workerType,
      webhookUrl: request.webhookUrl,
      webhookSecret: request.webhookSecret,
      linearIssueLabels: request.linearIssueLabels,
      hasChildren: request.hasChildren,
    };

    // Only add linearIssueId if provided
    if (request.linearIssueId !== undefined) {
      taskRequest.linearIssueId = request.linearIssueId;
    }

    // Only add traceId if provided
    if (request.traceId !== undefined) {
      taskRequest.traceId = request.traceId;
    }
    if (request.retriedFrom !== undefined) {
      taskRequest.retriedFrom = request.retriedFrom;
    }
    if (request.agentType !== undefined) {
      taskRequest.agentType = request.agentType;
    }
    if (request.sentryIssue !== undefined) {
      taskRequest.sentryIssue = request.sentryIssue;
    }
    if (request.executionMemoryContext !== undefined) {
      taskRequest.executionMemoryContext = request.executionMemoryContext;
    }
    if (request.trackingCommentId !== undefined) {
      taskRequest.trackingCommentId = request.trackingCommentId;
    }
    if (request.prNumber !== undefined) {
      taskRequest.prNumber = request.prNumber;
    }
    if (request.continuationPrNumber !== undefined) {
      taskRequest.continuationPrNumber = request.continuationPrNumber;
    }
    if (request.continuationPrBranch !== undefined) {
      taskRequest.continuationPrBranch = request.continuationPrBranch;
    }
    if (request.reviewTypes !== undefined) {
      taskRequest.reviewTypes = request.reviewTypes;
    }
    if (request.timeoutHours !== undefined) {
      taskRequest.timeoutHours = request.timeoutHours;
    }

    const body = JSON.stringify(taskRequest);
    const timestamp = Date.now();

    const workers: WorkerSettingsConfig[] = request.workerCredentials.workers
      .filter((worker) => worker.enabled !== false)
      .map((worker) => ({ ...worker, enabled: true }));

    if (workers.length === 0) {
      const blocker = classifyCodeTaskDispatchability({
        workerType: request.workerType,
        workers: [],
        healthByWorkerName: {},
      }) as DispatchBlocker;
      return err(dispatchErrorFromBlocker(blocker));
    }

    // Probe even previously excluded endpoints. An alias can change host policy.
    const healthResults = await this.workerHealthProbe.probeAllWorkers(workers);
    await this.rememberWorkerTypePolicies(request.ownerId, workers, healthResults);
    const dispatchabilityInput = {
      workerType: request.workerType,
      workers,
      healthByWorkerName: healthResults,
    };
    const dispatchability = classifyCodeTaskDispatchability(dispatchabilityInput);
    const unexpectedWorkerHealth = healthDiagnostics(workers, healthResults).filter(
      (details) => details.tag === 'unknown'
    );

    if (!dispatchability.dispatchable) {
      // Classified capability blockers are expected domain outcomes. The
      // dispatch pipeline persists them on the task, exposes current blockers
      // in the queue, and notifies the user. Malformed or incompatible health
      // responses remain capturable because they are unexpected contracts.
      this.logger.warn(
        {
          taskId: request.taskId,
          remediationFamily: 'code-task.dispatch',
          ...(request.dispatchAttemptId !== undefined && {
            dispatchAttemptId: request.dispatchAttemptId,
          }),
          workerType: request.workerType,
          reason: dispatchability.reason,
          workerNames: dispatchability.workerNames,
          terminal: isTerminalDispatchBlockerReason(dispatchability.reason),
          affectedTaskCount: 1,
          ...(unexpectedWorkerHealth.length > 0 && { unexpectedWorkerHealth }),
          [SKIP_SENTRY_KEY]: unexpectedWorkerHealth.length === 0,
        },
        'Dispatch blocked by worker capability or health state'
      );
      return err(dispatchErrorFromBlocker(dispatchability));
    }

    if (unexpectedWorkerHealth.length > 0) {
      this.logger.warn(
        {
          taskId: request.taskId,
          remediationFamily: 'code-task.dispatch',
          ...(request.dispatchAttemptId !== undefined && {
            dispatchAttemptId: request.dispatchAttemptId,
          }),
          workerType: request.workerType,
          reason: 'unexpected_worker_health_response',
          unexpectedWorkerHealth,
          [SKIP_SENTRY_KEY]: false,
        },
        'Worker health probe returned an unexpected response'
      );
    }

    const eligibleNames = new Set(dispatchability.workerNames);
    const workersWithCapacity = workers.flatMap((worker) => {
      const health = healthResults[worker.name];
      if (!eligibleNames.has(worker.name) || health?._tag !== 'healthy') return [];
      return [{ worker, available: health.available, failed: worker.name === request.failedWorkerLocation }];
    });

    // Prefer another eligible worker on retry and preserve configured order on ties.
    workersWithCapacity.sort((a, b) => Number(a.failed) - Number(b.failed) || b.available - a.available);

    this.logger.info(
      {
        workerOrder: workersWithCapacity.map((wc) => ({
          name: wc.worker.name,
          available: wc.available,
        })),
      },
      'Workers sorted by available capacity for dispatch'
    );

    return await this.dispatchToWorker(
      taskRequest,
      body,
      timestamp,
      workersWithCapacity.map(({ worker }) => worker),
      dispatchabilityInput,
      request.ownerId,
      request.dispatchAttemptId,
    );
  }

  private async rememberWorkerTypePolicies(
    ownerId: string,
    workers: readonly WorkerSettingsConfig[],
    healthResults: Record<string, WorkerHealthState>,
  ): Promise<void> {
    const settings = this.deps.workerSettingsRepo;
    if (settings === undefined) return;

    // Record newly observed policy for future probes that encounter a legacy
    // host. A cache failure does not change what the host confirmed for this attempt.
    await Promise.allSettled(workers.flatMap((worker) => {
      const health = healthResults[worker.name];
      if (!isCodeTaskWorkerTypePolicy(health)) return [];
      if (isCodeTaskWorkerTypePolicy(worker) && worker.workerTypesRevision >= health.workerTypesRevision) return [];
      return [settings.confirmWorkerTypePolicy(ownerId, worker, {
        enabledWorkerTypes: health.enabledWorkerTypes,
        workerTypesRevision: health.workerTypesRevision,
      })];
    }));
  }

  /**
   * Attempt to dispatch to a worker, with fallback only on definite rejection/capacity.
   * Uses per-request worker credentials for user isolation.
   */
  private async dispatchToWorker(
    taskRequest: WorkerTaskRequest,
    body: string,
    timestamp: number,
    workers: WorkerSettingsConfig[],
    dispatchabilityInput: ClassifyCodeTaskDispatchabilityInput,
    ownerId: string,
    dispatchAttemptId?: string,
  ): Promise<Result<DispatchResult, DispatchError>> {
    let sawCapacity503 = false;
    let sawExplicitRejection = false;
    const workerNamesRejectedForType = new Set<string>();

    for (const worker of workers) {
      let audience: string;
      try {
        audience = taskAudience(worker.url);
      } catch {
        return err({ code: 'dispatch_failed', message: 'Invalid task worker URL' });
      }
      // Generate nonce for replay protection
      const nonce = generateNonce();

      // Generate HMAC signature using this worker's signing secret
      const signatureResult = signDispatchRequest(
        { logger: this.logger, dispatchSigningSecret: worker.dispatchSigningSecret },
        { body, timestamp, nonce }
      );
      if (!signatureResult.ok) {
        this.logger.warn(
          {
            taskId: taskRequest.taskId,
            workerLocation: worker.name,
            ...(dispatchAttemptId !== undefined && { dispatchAttemptId }),
            [SKIP_SENTRY_KEY]: true,
          },
          'Failed to sign dispatch request'
        );
        sawExplicitRejection = true;
        continue;
      }

      const { signature } = signatureResult.value;

      try {
        const response = await this.tryDispatch(
          worker,
          taskRequest,
          body,
          timestamp,
          signature,
          nonce,
          ownerId,
          audience,
          dispatchAttemptId,
        );

        if (!response.ok) {
          if (response.error.code === 'worker_type_disabled') {
            workerNamesRejectedForType.add(worker.name);
            continue;
          }
          return response;
        }

        const workerResponse = response.value;

        if (workerResponse.status === 'accepted') {
          this.logger.info(
            { taskId: taskRequest.taskId, workerLocation: worker.name },
            'Task dispatched successfully to worker'
          );

          return ok({
            dispatched: true,
            workerLocation: worker.name,
            workerAudience: audience,
          });
        }

        this.logger.warn(
          {
            taskId: taskRequest.taskId,
            workerLocation: worker.name,
            reason: workerResponse.reason,
            ...(dispatchAttemptId !== undefined && { dispatchAttemptId }),
            [SKIP_SENTRY_KEY]: true,
          },
          'Worker rejected task'
        );
        sawExplicitRejection = true;
        continue;
      } catch (error) {
        this.logger.error(
          {
            taskId: taskRequest.taskId,
            workerLocation: worker.name,
            error,
            ...(dispatchAttemptId !== undefined && { dispatchAttemptId }),
            [SKIP_SENTRY_KEY]: true,
          },
          'Failed to dispatch to worker'
        );

        if (
          error instanceof Error
          && (error as Error & { code?: unknown }).code === '503'
        ) {
          sawCapacity503 = true;
          continue;
        }

        return err({
          code: 'network_error',
          message: `Network error: ${getErrorMessage(error)}`,
          outcomeUnknown: true,
          workerLocation: worker.name,
          workerAudience: audience,
        });
      }
    }

    // INT-619/INT-624: Distinguish capacity-related failures from other failures.
    if (sawCapacity503 && !sawExplicitRejection) {
      return err({
        code: 'at_capacity',
        message: 'All available workers are busy (returned 503)',
      });
    }

    if (workerNamesRejectedForType.size > 0 && !sawExplicitRejection) {
      // Every eligible candidate declined this worker type. Reclassification
      // identifies the remaining blocker among the hosts that were not eligible.
      const remaining = classifyCodeTaskDispatchability({
        ...dispatchabilityInput, workerNamesRejectedForType,
      }) as DispatchBlocker;
      return err(dispatchErrorFromBlocker(remaining));
    }

    return err({
      code: 'worker_unavailable',
      message: 'No workers available (all rejected or busy)',
    });
  }

  /**
   * Attempt to dispatch to a specific worker.
   * Uses per-request credentials for user isolation.
   */
  private async tryDispatch(
    worker: WorkerSettingsConfig,
    taskRequest: WorkerTaskRequest,
    body: string,
    timestamp: number,
    signature: string,
    nonce: string,
    ownerId: string,
    audience: string,
    dispatchAttemptId?: string,
  ): Promise<Result<WorkerTaskResponse, DispatchError>> {
    this.logger.debug(
      { taskId: taskRequest.taskId, workerLocation: worker.name },
      `Attempting dispatch to ${worker.name}`
    );

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'CF-Access-Client-Id': worker.cfAccessClientId,
      'CF-Access-Client-Secret': worker.cfAccessClientSecret,
      'X-Dispatch-Timestamp': String(timestamp),
      'X-Dispatch-Signature': signature,
      'X-Dispatch-Nonce': nonce,
    };

    if (this.deps.taskAccessKey === undefined || ownerId === '') {
      return err({ code: 'dispatch_failed', message: 'Task signing identity unavailable' });
    }
    headers[TASK_ACCESS_HEADER] = signTaskAccess(this.deps.taskAccessKey, {
      ownerId, worker: worker.name, audience,
      method: 'POST', path: '/tasks', taskId: taskRequest.taskId, body,
    });
    if (taskRequest.traceId !== undefined) {
      headers['X-Trace-Id'] = taskRequest.traceId;
    }

    const response = await this.fetchWithTimeout(audience + '/tasks', {
      method: 'POST',
      redirect: 'error',
      headers,
      body,
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      this.logger.warn(
        {
          taskId: taskRequest.taskId,
          workerLocation: worker.name,
          status: response.status,
          ...(dispatchAttemptId !== undefined && { dispatchAttemptId }),
          [SKIP_SENTRY_KEY]: true,
        },
        'Worker dispatch request failed'
      );

      // 503 is the worker's definite capacity response, so another worker is safe.
      if (response.status === 503) {
        const error = new Error(`HTTP ${String(response.status)}`) as Error & { code?: string };
        error.code = String(response.status);
        throw error;
      }

      if (isAmbiguousDispatchStatus(response.status)) {
        return err({
          code: 'network_error',
          message: `Worker dispatch outcome is ambiguous (HTTP ${String(response.status)}); refusing multi-worker fallback`,
          outcomeUnknown: true,
          workerLocation: worker.name,
          workerAudience: audience,
        });
      }

      const errorText = typeof response.text === 'function'
        ? await response.text().catch(() => '')
        : '';
      const typeRefusal = workerTypeRefusalMessage(response.status, errorText);
      if (typeRefusal !== undefined) {
        return err({ code: 'worker_type_disabled', message: typeRefusal });
      }
      const errorMessage = extractErrorMessage(errorText);

      return err({
        code: 'dispatch_failed',
        message:
          errorMessage.length > 0
            ? `Worker returned HTTP ${String(response.status)}: ${errorMessage}`
            : `Worker returned HTTP ${String(response.status)}`,
      });
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return err({
        code: 'network_error',
        message: 'Worker returned invalid JSON response',
        outcomeUnknown: true,
        workerLocation: worker.name,
        workerAudience: audience,
      });
    }

    if (!isWorkerTaskResponse(data)) {
      return err({
        code: 'network_error',
        message: 'Worker returned an unknown response after the dispatch POST',
        outcomeUnknown: true,
        workerLocation: worker.name,
        workerAudience: audience,
      });
    }

    return ok(data);
  }

  /**
   * Fetch with timeout using AbortSignal.
   */
  private async fetchWithTimeout(url: string, options: RequestInit & { signal: AbortSignal }): Promise<Response> {
    return await performHttpFetch(url, options);
  }

  async sendMessageToWorker(
    taskId: string,
    message: string,
    credentials: TaskMessageWorkerCredentials
  ): Promise<Result<{ action: 'queued' | 'resumed' }, { code: string; message: string }>> {
    this.logger.info({ taskId }, 'Sending message to worker task');

    if (credentials.resume !== undefined) {
      const { ownerId, workerType, worker } = credentials.resume;
      const health = await this.workerHealthProbe.probeWorker({ ...worker, url: credentials.url });
      await this.rememberWorkerTypePolicies(ownerId, [worker], { [worker.name]: health });
      if (excludesWorkerType(worker, health, workerType)) {
        return err({
          code: 'worker_type_disabled',
          message: `This worker has disabled ${workerType}. Enable this task type on the assigned worker to resume the task.`,
        });
      }
    }

    const body = JSON.stringify({ message });
    const timestamp = Date.now();
    const nonce = generateNonce();

    const signatureResult = signDispatchRequest(
      { logger: this.logger, dispatchSigningSecret: credentials.dispatchSigningSecret },
      { body, timestamp, nonce }
    );
    if (!signatureResult.ok) {
      return err({
        code: 'signing_failed',
        message: `Failed to sign message request: ${signatureResult.error.message}`,
      });
    }

    try {
      const response = await this.fetchWithTimeout(`${credentials.url}/tasks/${encodeURIComponent(taskId)}/message`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'CF-Access-Client-Id': credentials.cfAccessClientId,
          'CF-Access-Client-Secret': credentials.cfAccessClientSecret,
          'X-Dispatch-Timestamp': String(timestamp),
          'X-Dispatch-Signature': signatureResult.value.signature,
          'X-Dispatch-Nonce': nonce,
        },
        body,
        signal: AbortSignal.timeout(30000),
      });

      if (!response.ok) {
        // HTTP 410 Gone indicates the session has expired - the worker container was cleaned up
        if (response.status === 410) {
          const errorText = await response.text().catch(() => 'Session expired');
          const errorMessage = extractErrorMessage(errorText);
          return err({
            code: 'session_expired',
            message: errorMessage.length > 0 ? errorMessage : 'Session has expired — the worker container was cleaned up.',
          });
        }
        // 502/503/504 and Cloudflare 520-530 are transient infrastructure errors
        if (isRetryableInfraStatus(response.status)) {
          return err({
            code: 'worker_unavailable',
            message: `Worker is unreachable (HTTP ${String(response.status)})`,
          });
        }
        const errorText = await response.text().catch(() => 'Unknown error');
        const typeRefusal = workerTypeRefusalMessage(response.status, errorText);
        if (typeRefusal !== undefined) {
          return err({ code: 'worker_type_disabled', message: typeRefusal });
        }
        const errorMessage = extractErrorMessage(errorText);
        return err({
          code: 'worker_error',
          message: `Worker returned HTTP ${String(response.status)}: ${errorMessage}`,
        });
      }

      const data = (await response.json()) as { action: 'queued' | 'resumed'; pendingMessages?: string[] };
      return ok(data);
    } catch (error) {
      return err({
        code: 'network_error',
        message: `Failed to send message to worker: ${getErrorMessage(error)}`,
      });
    }
  }

  async cancelOnWorker(
    taskId: string,
    location: string,
    credentials?: WorkerCancellationCredentials,
  ): Promise<void> {
    this.logger.info({ taskId, location }, 'Sending cancellation request to worker');

    if (credentials === undefined) {
      this.logger.warn({ taskId, location }, 'No credentials provided for cancellation, skipping worker notification');
      throw new Error(`Worker cancellation credentials unavailable for ${location}`);
    }

    if (this.deps.taskAccessKey === undefined) throw new Error('Task signing identity unavailable');
    const target = taskAudience(credentials.url);
    const assignedAudience = credentials.workerAudience ?? this.deps.legacyTaskBindings?.find(
      (entry) => entry.ownerId === credentials.ownerId && entry.worker === location,
    )?.audience;
    if (assignedAudience !== target) throw new Error('Worker cancellation destination is unverified');
    const path = '/tasks/' + encodeURIComponent(taskId);
    const proof = signTaskAccess(this.deps.taskAccessKey, {
      ownerId: credentials.ownerId, worker: location, audience: assignedAudience,
      taskId, method: 'DELETE', path, body: '',
    });
    let response: Response;
    try {
      response = await this.fetchWithTimeout(target + path, {
        method: 'DELETE',
        redirect: 'error',
        headers: {
          [TASK_ACCESS_HEADER]: proof,
          'CF-Access-Client-Id': credentials.cfAccessClientId,
          'CF-Access-Client-Secret': credentials.cfAccessClientSecret,
        },
        signal: AbortSignal.timeout(10000),
      });

    } catch (error) {
      this.logger.warn({ taskId, location, error: getErrorMessage(error) }, 'Failed to notify worker of cancellation');
      throw error;
    }

    if (!response.ok) {
      if (response.status === 409) {
        this.logger.warn(
          { taskId, location, status: response.status, [SKIP_SENTRY_KEY]: true },
          'Worker cancellation target already completed'
        );
        return;
      }

      this.logger.warn(
        { taskId, location, status: response.status },
        'Worker cancellation request failed'
      );
      throw new Error(`Worker cancellation failed with HTTP ${String(response.status)}`);
    }

    this.logger.info({ taskId, location }, 'Worker cancellation request successful');
  }
}

/**
 * Factory function to create task dispatcher service.
 */
export function createTaskDispatcherService(deps: TaskDispatcherDeps): TaskDispatcherService {
  return new TaskDispatcherImpl(deps);
}
