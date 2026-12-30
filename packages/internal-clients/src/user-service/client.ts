/**
 * HTTP client for user-service internal API.
 * Provides access to user API keys and LLM client creation.
 */

import type { Result } from '@intexuraos/common-core';
import { err, ERROR_HTTP_STATUS, getErrorMessage, ok } from '@intexuraos/common-core';
import {
  DEFAULT_PLATFORM_LLM_MODEL,
  IntexAgentModels,
  isDefaultEligibleModel,
  isIntexAgentModel,
  LlmProviders,
  normalizeLlmModelPreferenceForRead,
  type ExecutableLlmProvider,
  type DefaultEligibleModel,
} from '@intexuraos/llm-contract';
import {
  createLlmClient,
  type LlmClientConfig,
  type LlmGenerateClient,
  type GenerateOptions,
} from '@intexuraos/llm-factory';
import { z } from 'zod';
import {
  createInternalHttpClient,
  type InternalHttpClientError,
} from '../shared/createInternalHttpClient.js';

import type {
  UserServiceConfig,
  UserServiceError,
  DecryptedApiKeys,
  UserServiceClient,
  OAuthTokenResult,
  OAuthProvider,
  UserTimezoneLookupOptions,
  IntexAgentRuntimeSettingsClient,
  IntexAgentRuntimeSettingsClientError,
  IntexAgentRuntimeSettingsV1,
} from './types.js';

export type { LlmProvider } from '@intexuraos/llm-contract';
export type {
  UserServiceConfig,
  UserServiceError,
  DecryptedApiKeys,
  UserServiceClient,
  OAuthTokenResult,
  OAuthProvider,
  UserTimezoneLookupOptions,
  IntexAgentRuntimeSettingsClient,
  IntexAgentRuntimeSettingsClientError,
  IntexAgentRuntimeSettingsV1,
} from './types.js';

const privateTransportLogger = {
  warn: (): void => undefined,
};

const gitHubUsernameResponse = z.object({
  success: z.literal(true),
  data: z.object({ userId: z.string().regex(/\S/) }),
});

function hasOnlyOwnKeys(value: object, expectedKeys: readonly string[]): boolean {
  const ownKeys = Object.keys(value);
  return (
    ownKeys.length === expectedKeys.length &&
    expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function ownValue(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function isRuntimeSettingsObject(value: unknown): value is object {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Reflect.getPrototypeOf(value);
  return prototype === Object.prototype;
}

const runtimeSettingsDiagnosticsKeys: readonly string[] = [
  'requestId',
  'durationMs',
  'downstreamStatus',
  'downstreamRequestId',
  'endpointCalled',
];

function hasOwnKey(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isRuntimeSettingsDiagnostics(value: unknown): boolean {
  if (!isRuntimeSettingsObject(value)) {
    return false;
  }

  const ownKeys = Object.keys(value);
  if (
    !hasOwnKey(value, 'requestId') ||
    ownKeys.some((key) => !runtimeSettingsDiagnosticsKeys.includes(key))
  ) {
    return false;
  }

  const requestId = ownValue(value, 'requestId');
  const durationMs = ownValue(value, 'durationMs');
  const downstreamStatus = ownValue(value, 'downstreamStatus');
  const downstreamRequestId = ownValue(value, 'downstreamRequestId');
  const endpointCalled = ownValue(value, 'endpointCalled');

  return (
    typeof requestId === 'string' &&
    (!hasOwnKey(value, 'durationMs') ||
      (typeof durationMs === 'number' && Number.isFinite(durationMs))) &&
    (!hasOwnKey(value, 'downstreamStatus') || Number.isInteger(downstreamStatus)) &&
    (!hasOwnKey(value, 'downstreamRequestId') || typeof downstreamRequestId === 'string') &&
    (!hasOwnKey(value, 'endpointCalled') || typeof endpointCalled === 'string')
  );
}

function hasValidOptionalDiagnostics(value: object, requiredKeys: readonly string[]): boolean {
  if (!hasOwnKey(value, 'diagnostics')) {
    return hasOnlyOwnKeys(value, requiredKeys);
  }

  return (
    hasOnlyOwnKeys(value, [...requiredKeys, 'diagnostics']) &&
    isRuntimeSettingsDiagnostics(ownValue(value, 'diagnostics'))
  );
}

type RuntimeSettingsEnvelopeResult =
  | { status: 'data'; data: unknown }
  | { status: 'api_error' }
  | { status: 'malformed' };

function decodeRuntimeSettingsEnvelope(value: unknown): RuntimeSettingsEnvelopeResult {
  if (!isRuntimeSettingsObject(value)) {
    return { status: 'malformed' };
  }

  const success = ownValue(value, 'success');
  if (success === true) {
    if (!hasValidOptionalDiagnostics(value, ['success', 'data'])) {
      return { status: 'malformed' };
    }
    return { status: 'data', data: ownValue(value, 'data') };
  }

  if (success === false) {
    if (!hasValidOptionalDiagnostics(value, ['success', 'error'])) {
      return { status: 'malformed' };
    }

    const error = ownValue(value, 'error');
    if (
      !isRuntimeSettingsObject(error) ||
      (!hasOnlyOwnKeys(error, ['code', 'message']) &&
        !hasOnlyOwnKeys(error, ['code', 'message', 'details']))
    ) {
      return { status: 'malformed' };
    }

    const errorCode = ownValue(error, 'code');
    if (
      typeof errorCode !== 'string' ||
      !Object.hasOwn(ERROR_HTTP_STATUS, errorCode) ||
      typeof ownValue(error, 'message') !== 'string'
    ) {
      return { status: 'malformed' };
    }

    return { status: 'api_error' };
  }

  return { status: 'malformed' };
}

function decodeIntexAgentRuntimeSettings(value: unknown): IntexAgentRuntimeSettingsV1 | undefined {
  if (!isRuntimeSettingsObject(value)) {
    return undefined;
  }

  const status = ownValue(value, 'status');
  if (status === 'available') {
    if (
      !hasOnlyOwnKeys(value, [
        'status',
        'effectiveModel',
        'explicitModel',
        'source',
        'revision',
        'timeZone',
      ])
    ) {
      return undefined;
    }

    const effectiveModel = ownValue(value, 'effectiveModel');
    const explicitModel = ownValue(value, 'explicitModel');
    const source = ownValue(value, 'source');
    const revision = ownValue(value, 'revision');
    const timeZone = ownValue(value, 'timeZone');
    if (
      !isIntexAgentModel(effectiveModel) ||
      (explicitModel !== null && !isIntexAgentModel(explicitModel)) ||
      (source !== 'explicit' && source !== 'default_absent') ||
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      typeof timeZone !== 'string'
    ) {
      return undefined;
    }

    if (
      (source === 'explicit' && (explicitModel === null || effectiveModel !== explicitModel)) ||
      (source === 'default_absent' &&
        (explicitModel !== null || effectiveModel !== IntexAgentModels.DeepSeekV4Flash))
    ) {
      return undefined;
    }

    return { status, effectiveModel, explicitModel, source, revision, timeZone };
  }

  if (status === 'unavailable') {
    if (!hasOnlyOwnKeys(value, ['status', 'effectiveModel', 'source', 'timeZone'])) {
      return undefined;
    }

    const effectiveModel = ownValue(value, 'effectiveModel');
    const source = ownValue(value, 'source');
    const timeZone = ownValue(value, 'timeZone');
    if (
      effectiveModel !== IntexAgentModels.DeepSeekV4Flash ||
      source !== 'platform_default' ||
      typeof timeZone !== 'string'
    ) {
      return undefined;
    }

    return {
      status,
      effectiveModel: IntexAgentModels.DeepSeekV4Flash,
      source,
      timeZone,
    };
  }

  return undefined;
}

function runtimeSettingsError(
  code: IntexAgentRuntimeSettingsClientError['code']
): IntexAgentRuntimeSettingsClientError {
  switch (code) {
    case 'TIMEOUT':
      return { code, message: 'User Service runtime settings request timed out' };
    case 'MALFORMED_RESPONSE':
      return { code, message: 'User Service runtime settings response was malformed' };
    case 'NETWORK_ERROR':
    case 'API_ERROR':
      return { code, message: 'User Service runtime settings request failed' };
  }
}

export function providerToKeyField(provider: ExecutableLlmProvider): string {
  return provider;
}

function resolveOpenRouterApiKey(
  userApiKey: unknown,
  platformApiKey: string | undefined
): string | undefined {
  const normalize = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  };

  return normalize(userApiKey) ?? normalize(platformApiKey);
}

/**
 * Create a user service client with the given configuration.
 */
export function createUserServiceClient(
  config: UserServiceConfig
): UserServiceClient & IntexAgentRuntimeSettingsClient {
  const { logger } = config;
  const privateHttp = createInternalHttpClient({
    baseUrl: config.baseUrl,
    token: config.internalAuthToken,
    logger: privateTransportLogger,
    defaultTimeoutMs: 30_000,
  });

  return {
    async resolveIntexAgentRuntimeSettings(
      userId: string
    ): Promise<Result<IntexAgentRuntimeSettingsV1, IntexAgentRuntimeSettingsClientError>> {
      const response = await privateHttp.request<unknown>({
        method: 'GET',
        path: `/internal/users/${encodeURIComponent(userId)}/settings/intex-agent-runtime`,
        timeoutMs: 30_000,
        responseMode: 'raw',
      });

      if (!response.ok) {
        if (response.error.code === 'TIMEOUT') {
          return err(runtimeSettingsError('TIMEOUT'));
        }
        return err(
          runtimeSettingsError(
            response.error.code === 'NETWORK_ERROR' ? 'NETWORK_ERROR' : 'API_ERROR'
          )
        );
      }

      const envelope = decodeRuntimeSettingsEnvelope(response.value);
      if (envelope.status === 'malformed') {
        return err(runtimeSettingsError('MALFORMED_RESPONSE'));
      }
      if (envelope.status === 'api_error') {
        return err(runtimeSettingsError('API_ERROR'));
      }

      const settings = decodeIntexAgentRuntimeSettings(envelope.data);
      if (settings === undefined) {
        return err(runtimeSettingsError('MALFORMED_RESPONSE'));
      }

      return ok(settings);
    },

    async getApiKeys(userId: string): Promise<Result<DecryptedApiKeys, UserServiceError>> {
      try {
        const response = await fetch(
          `${config.baseUrl}/internal/users/${encodeURIComponent(userId)}/llm-keys`,
          {
            headers: {
              'X-Internal-Auth': config.internalAuthToken,
            },
          }
        );

        if (!response.ok) {
          return err({
            code: 'API_ERROR',
            message: `HTTP ${String(response.status)}`,
          });
        }

        const body = (await response.json()) as {
          success: boolean;
          data: {
            openrouter?: string | null;
          };
        };

        const openRouterApiKey = resolveOpenRouterApiKey(
          body.data.openrouter,
          config.platformOpenRouterApiKey
        );
        const result: DecryptedApiKeys = {};
        if (openRouterApiKey !== undefined) {
          result.openrouter = openRouterApiKey;
        }

        return ok(result);
      } catch (error) {
        const message = getErrorMessage(error);
        return err({
          code: 'NETWORK_ERROR',
          message,
        });
      }
    },

    async getLlmClient(userId: string): Promise<Result<LlmGenerateClient, UserServiceError>> {
      logger.info({ userId }, 'Creating LLM client for user');

      try {
        // Step 1: Fetch user settings to get default model
        const settingsResponse = await fetch(
          `${config.baseUrl}/internal/users/${encodeURIComponent(userId)}/settings`,
          {
            headers: {
              'X-Internal-Auth': config.internalAuthToken,
            },
          }
        );

        if (!settingsResponse.ok) {
          logger.error(
            { userId, status: settingsResponse.status },
            'Failed to fetch user settings'
          );
          return err({
            code: 'API_ERROR',
            message: `Failed to fetch user settings: HTTP ${String(settingsResponse.status)}`,
          });
        }

        const settingsBody = (await settingsResponse.json()) as {
          success: boolean;
          data: {
            llmPreferences?: {
              defaultModel: string;
              fallbackModel?: string;
            };
          };
        };

        // Step 2: Determine model (use user's preference or default)
        const rawModel =
          settingsBody.data.llmPreferences?.defaultModel ?? DEFAULT_PLATFORM_LLM_MODEL;
        const fallbackModelRaw = settingsBody.data.llmPreferences?.fallbackModel;

        const defaultModel = normalizeLlmModelPreferenceForRead(rawModel);
        const fallbackModel =
          fallbackModelRaw === undefined
            ? undefined
            : normalizeLlmModelPreferenceForRead(fallbackModelRaw);

        const provider = LlmProviders.OpenRouter;

        const keysResponse = await fetch(
          `${config.baseUrl}/internal/users/${encodeURIComponent(userId)}/llm-keys`,
          {
            headers: {
              'X-Internal-Auth': config.internalAuthToken,
            },
          }
        );

        if (!keysResponse.ok) {
          logger.error({ userId, status: keysResponse.status }, 'Failed to fetch API keys');
          return err({
            code: 'API_ERROR',
            message: `Failed to fetch API keys: HTTP ${String(keysResponse.status)}`,
          });
        }

        const keysBody = (await keysResponse.json()) as {
          success: boolean;
          data: Record<string, string | null | undefined>;
        };

        const apiKey = resolveOpenRouterApiKey(
          keysBody.data['openrouter'],
          config.platformOpenRouterApiKey
        );

        if (apiKey === undefined) {
          logger.info({ userId, provider }, 'No API key configured for provider');
          return err({
            code: 'NO_API_KEY',
            message: 'No OpenRouter access is available for this user.',
          });
        }
        const resolvedApiKey = apiKey;

        // The fallback uses the same resolved OpenRouter access as the primary client.
        function buildClientForModel(model: DefaultEligibleModel): LlmGenerateClient {
          return createLlmClient({
            apiKey: resolvedApiKey,
            model,
            userId,
            logger: config.logger,
            usageSink: config.usageSink,
            ownerType: 'user',
          });
        }

        // Step 4: Create and return the LLM client
        const clientConfig: LlmClientConfig = {
          apiKey: resolvedApiKey,
          model: defaultModel,
          userId,
          logger: config.logger,
          usageSink: config.usageSink,
          ownerType: 'user',
        };

        const client: LlmGenerateClient = createLlmClient(clientConfig);

        logger.info({ userId, model: defaultModel, provider }, 'LLM client created successfully');

        // Step 6: Wrap with fallback retry if fallback model is configured
        if (
          fallbackModel !== undefined &&
          fallbackModel !== defaultModel &&
          isDefaultEligibleModel(fallbackModel)
        ) {
          const primaryClient = client;
          const wrappedClient: LlmGenerateClient = {
            async generate(prompt: string, options: GenerateOptions) {
              const primaryResult = await primaryClient.generate(prompt, options);
              if (primaryResult.ok) return primaryResult;

              logger.warn(
                {
                  userId,
                  primaryModel: defaultModel,
                  fallbackModel,
                  error: primaryResult.error,
                  _skipSentry: true,
                },
                'Primary model failed, attempting fallback'
              );

              const fallbackClient = buildClientForModel(fallbackModel);
              const fallbackResult = await fallbackClient.generate(prompt, options);
              if (fallbackResult.ok) {
                logger.info(
                  { userId, primaryModel: defaultModel, fallbackModel },
                  'Fallback model succeeded after primary failure'
                );
              }
              return fallbackResult;
            },
          };
          return ok(wrappedClient);
        }

        return ok(client);
      } catch (error) {
        logger.error(
          { userId, error: getErrorMessage(error) },
          'Network error while creating LLM client'
        );
        const message = getErrorMessage(error);
        return err({
          code: 'NETWORK_ERROR',
          message,
        });
      }
    },

    async reportLlmSuccess(userId: string, provider: ExecutableLlmProvider): Promise<void> {
      try {
        await fetch(
          `${config.baseUrl}/internal/users/${encodeURIComponent(userId)}/llm-keys/${provider}/last-used`,
          {
            method: 'POST',
            headers: {
              'X-Internal-Auth': config.internalAuthToken,
            },
          }
        );
      } catch {
        // Best effort - don't block on failure
      }
    },

    async resolveGitHubUsername(
      gitHubUsername: string
    ): Promise<Result<{ userId: string } | null, UserServiceError>> {
      const request = await privateHttp.request<{ status: number; body: unknown }>({
        path: `/internal/users/by-github-username/${encodeURIComponent(gitHubUsername)}`,
        method: 'GET',
        timeoutMs: 2000,
        privateRequest: true,
        responseMode: 'raw-with-status',
      });
      if (!request.ok) {
        // Raw modes do not decode envelopes. Never forward the response body.
        const error = request.error as Extract<
          InternalHttpClientError,
          { code: 'NETWORK_ERROR' | 'TIMEOUT' | 'API_ERROR' }
        >;
        if (error.code === 'TIMEOUT') {
          return err({ code: 'NETWORK_ERROR', networkCode: 'ETIMEDOUT', message: error.message });
        }
        if (error.code === 'NETWORK_ERROR') return err(error);
        if (error.status === 404) return ok(null);
        return err({ code: 'API_ERROR', statusCode: error.status, message: error.message });
      }
      const { status: statusCode, body } = request.value;
      const parsed = gitHubUsernameResponse.safeParse(body);
      if (!parsed.success) {
        return err({
          code: 'API_ERROR',
          statusCode,
          message: 'Invalid GitHub username lookup response',
        });
      }
      return ok(parsed.data.data);
    },

    async getUserTimezone(
      userId: string,
      options?: UserTimezoneLookupOptions
    ): Promise<string | undefined> {
      try {
        const response = await fetch(
          `${config.baseUrl}/internal/users/${encodeURIComponent(userId)}/settings`,
          {
            headers: { 'X-Internal-Auth': config.internalAuthToken },
            ...(options?.signal !== undefined ? { signal: options.signal } : {}),
          }
        );

        if (!response.ok) {
          if (options?.throwOnError === true) {
            throw new Error(`HTTP ${String(response.status)}`);
          }
          logger.warn({ userId, status: response.status }, 'Failed to fetch user timezone');
          return undefined;
        }

        const body = (await response.json()) as {
          success: boolean;
          data: {
            timezone?: string;
          };
        };

        return body.data.timezone;
      } catch (error) {
        if (options?.throwOnError === true) {
          throw error;
        }
        logger.warn({ userId, error: getErrorMessage(error) }, 'Failed to fetch user timezone');
        return undefined;
      }
    },

    async getOAuthToken(
      userId: string,
      provider: OAuthProvider
    ): Promise<Result<OAuthTokenResult, UserServiceError>> {
      try {
        const response = await fetch(
          `${config.baseUrl}/internal/users/${encodeURIComponent(userId)}/oauth/${provider}/token`,
          {
            headers: { 'X-Internal-Auth': config.internalAuthToken },
          }
        );

        if (!response.ok) {
          const errorBody = (await response.json()) as { code?: string; error?: string };
          const code = errorBody.code;

          if (code === 'CONNECTION_NOT_FOUND' || response.status === 404) {
            return err({ code: 'CONNECTION_NOT_FOUND', message: 'OAuth not connected' });
          }
          if (code === 'TOKEN_REFRESH_FAILED') {
            return err({ code: 'TOKEN_REFRESH_FAILED', message: 'Failed to refresh token' });
          }
          if (code === 'CONFIGURATION_ERROR') {
            return err({ code: 'OAUTH_NOT_CONFIGURED', message: 'OAuth not configured' });
          }

          return err({
            code: 'API_ERROR',
            message: errorBody.error ?? `HTTP ${String(response.status)}`,
          });
        }

        const body = (await response.json()) as {
          success: boolean;
          data: { accessToken: string; email: string };
        };
        return ok({ accessToken: body.data.accessToken, email: body.data.email });
      } catch (error) {
        return err({ code: 'NETWORK_ERROR', message: getErrorMessage(error) });
      }
    },
  };
}
