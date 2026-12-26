/**
 * Tests for Fastify error handler integration.
 *
 * Note: Full integration tests require the common-http plugin which adds
 * the reply.fail() method. These tests verify the error handler behavior
 * for the parts we can test without that plugin.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MonitoringWatchError } from '@intexuraos/common-core';
import pino from 'pino';
import { createSentryStream } from '../transport.js';
import { setupSentryErrorHandler } from '../fastify.js';
import * as Sentry from '@sentry/node';
import Fastify, { type FastifyInstance, type FastifyError, type FastifyReply } from 'fastify';

// Mock Sentry - must be defined inline to avoid hoisting issues
vi.mock('@sentry/node', () => {
  const mockSetTag = vi.fn();
  const mockSetContext = vi.fn();
  const mockCaptureException = vi.fn();
  return {
    withScope: vi.fn((callback: (scope: unknown) => void) => {
      callback({
        setTag: mockSetTag,
        setContext: mockSetContext,
        setExtras: vi.fn(),
        setLevel: vi.fn(),
      });
    }),
    captureException: mockCaptureException,
  };
});

function addMockFailMethod(app: FastifyInstance): void {
  app.decorateReply(
    'fail',
    function (
      this: FastifyReply,
      _code: string,
      _message: string,
      _diagnostics?: unknown,
      _details?: unknown
    ) {
      return this.send({ error: _code, message: _message, details: _details });
    }
  );
}

describe('setupSentryErrorHandler', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    app = Fastify({ logger: false });
    addMockFailMethod(app);
    vi.clearAllMocks();
  });

  it('sends error to Sentry with request context', async () => {
    setupSentryErrorHandler(app);

    // Add a route that throws
    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    // Since we don't have the common-http plugin, we get 500 with Fastify's default error
    expect(response.statusCode).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('keeps the Pino error log but sends one exception with request context', async () => {
    const logs: string[] = [];
    vi.stubEnv('INTEXURAOS_SENTRY_DSN', 'test');
    const stream = createSentryStream(
      pino.multistream([
        {
          stream: {
            write(chunk: string): void {
              logs.push(chunk);
            },
          },
        },
      ])
    );
    vi.unstubAllEnvs();
    const server = Fastify({ logger: { stream }, disableRequestLogging: true });
    addMockFailMethod(server);
    setupSentryErrorHandler(server);
    const error = new MonitoringWatchError('reset', 42, false);
    server.get('/internal/monitoring/status', async () => {
      throw error;
    });
    const response = await server.inject({ method: 'GET', url: '/internal/monitoring/status' });
    await server.close();
    expect(response.statusCode).toBe(500);
    expect(logs.join('')).toContain('Unhandled error');
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(error);
    const callback = vi.mocked(Sentry.withScope).mock.calls[0]?.[0] as unknown as (scope: {
      setTag: ReturnType<typeof vi.fn>;
      setContext: ReturnType<typeof vi.fn>;
    }) => void;
    const setTag = vi.fn();
    callback({ setTag, setContext: vi.fn() });
    expect(setTag).toHaveBeenCalledWith('watch.reason', 'reset');
    expect(setTag).toHaveBeenCalledWith('watch.target_current', 'false');
    expect(setTag).toHaveBeenCalledWith('watch.frame_age_ms', '42');
    expect(setTag).toHaveBeenCalledWith('url', '/internal/monitoring/status');
  });

  it('uses the normalized route template in Sentry and excludes dynamic ids and query text', async () => {
    const setTag = vi.fn();
    const setContext = vi.fn();
    vi.mocked(Sentry.withScope).mockImplementationOnce(((
      callback: (scope: { setTag: typeof setTag; setContext: typeof setContext }) => void
    ) => {
      callback({ setTag, setContext });
    }) as never);
    setupSentryErrorHandler(app);
    app.get('/sessions/:sessionId/attachments/:attachmentId', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/sessions/private-session/attachments/private-attachment?question=private-text',
    });

    expect(response.statusCode).toBe(500);
    expect(setTag).toHaveBeenCalledWith('url', '/sessions/:sessionId/attachments/:attachmentId');
    expect(setContext).toHaveBeenCalledWith(
      'request',
      expect.objectContaining({
        url: '/sessions/:sessionId/attachments/:attachmentId',
        method: 'GET',
      })
    );
    const sentryPayload = JSON.stringify([setTag.mock.calls, setContext.mock.calls]);
    expect(sentryPayload).not.toContain('private-session');
    expect(sentryPayload).not.toContain('private-attachment');
    expect(sentryPayload).not.toContain('private-text');
  });

  it('uses a safe fallback when Fastify provides no route template', async () => {
    const setTag = vi.fn();
    const setContext = vi.fn();
    vi.mocked(Sentry.withScope).mockImplementationOnce(((
      callback: (scope: { setTag: typeof setTag; setContext: typeof setContext }) => void
    ) => {
      callback({ setTag, setContext });
    }) as never);
    setupSentryErrorHandler(app);
    app.setNotFoundHandler(async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({ method: 'GET', url: '/missing-template' });

    expect(response.statusCode).toBe(500);
    expect(setTag).toHaveBeenCalledWith('url', 'unmatched_route');
    expect(setContext).toHaveBeenCalledWith(
      'request',
      expect.objectContaining({ url: 'unmatched_route', method: 'GET' })
    );
  });

  it('handles Sentry failures gracefully', async () => {
    // Make Sentry.withScope throw
    vi.mocked(Sentry.withScope).mockImplementationOnce(() => {
      throw new Error('Sentry failed');
    });

    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    // Error handling should still work even if Sentry fails
    expect(response.statusCode).toBe(500);
  });

  it('captures only sanitized context and error details for configured private routes', async () => {
    const logChunks: string[] = [];
    const privateApp = Fastify({
      logger: {
        stream: {
          write(chunk: string): void {
            logChunks.push(chunk);
          },
        },
      },
      disableRequestLogging: true,
    });
    addMockFailMethod(privateApp);
    setupSentryErrorHandler(privateApp, {
      privatePathPrefixes: ['/internal/matrix-corpus/', '/internal/test-runs/'],
    });
    privateApp.get('/internal/matrix-corpus/runs/:runId/fail', async () => {
      throw new Error('RAW_MATRIX_ERROR_SENTINEL');
    });

    const response = await privateApp.inject({
      method: 'GET',
      url: '/internal/matrix-corpus/runs/RUN_SENTRY_SENTINEL/fail?secret=QUERY_SENTRY_SENTINEL',
      headers: {
        'x-matrix-corpus-user-id': 'USER_HEADER_SENTINEL',
        'x-matrix-corpus-session-id': 'SESSION_HEADER_SENTINEL',
      },
    });

    expect(response.statusCode).toBe(500);
    const capturedError = vi.mocked(Sentry.captureException).mock.calls[0]?.[0] as Error;
    expect(capturedError.message).toBe('Private request failed');

    const scopeCallback = vi.mocked(Sentry.withScope).mock.calls[0]?.[0] as unknown as (
      scope: Readonly<{ setTag: ReturnType<typeof vi.fn>; setContext: ReturnType<typeof vi.fn> }>
    ) => void;
    const scope = { setTag: vi.fn(), setContext: vi.fn() };
    scopeCallback(scope);
    const serializedSentryContext = JSON.stringify({
      tags: scope.setTag.mock.calls,
      contexts: scope.setContext.mock.calls,
    });
    const serializedLogs = logChunks.join('');

    expect(serializedSentryContext).toContain('/internal/matrix-corpus/[REDACTED]');
    expect(serializedSentryContext).toContain('[REDACTED]');
    for (const sentinel of [
      'RUN_SENTRY_SENTINEL',
      'QUERY_SENTRY_SENTINEL',
      'USER_HEADER_SENTINEL',
      'SESSION_HEADER_SENTINEL',
      'RAW_MATRIX_ERROR_SENTINEL',
    ]) {
      expect(serializedSentryContext).not.toContain(sentinel);
      expect(serializedLogs).not.toContain(sentinel);
    }
    await privateApp.close();
  });

  it('keeps private request details redacted when Sentry capture fails', async () => {
    const logChunks: string[] = [];
    const privateApp = Fastify({
      logger: {
        stream: {
          write(chunk: string): void {
            logChunks.push(chunk);
          },
        },
      },
      disableRequestLogging: true,
    });
    addMockFailMethod(privateApp);
    vi.mocked(Sentry.withScope).mockImplementationOnce(() => {
      throw new Error('PRIVATE_SENTRY_FAILURE_SENTINEL');
    });
    setupSentryErrorHandler(privateApp, {
      privatePathPrefixes: ['/internal/matrix-corpus/'],
    });
    privateApp.get('/internal/matrix-corpus/runs/:runId/fail', async () => {
      throw new Error('PRIVATE_ROUTE_FAILURE_SENTINEL');
    });

    const response = await privateApp.inject({
      method: 'GET',
      url: '/internal/matrix-corpus/runs/PRIVATE_RUN_SENTINEL/fail',
    });

    expect(response.statusCode).toBe(500);
    const serializedLogs = logChunks.join('');
    expect(serializedLogs).toContain('SENTRY_CAPTURE_FAILED');
    expect(serializedLogs).toContain('privateRequest');
    for (const sentinel of [
      'PRIVATE_SENTRY_FAILURE_SENTINEL',
      'PRIVATE_ROUTE_FAILURE_SENTINEL',
      'PRIVATE_RUN_SENTINEL',
    ]) {
      expect(serializedLogs).not.toContain(sentinel);
    }
    await privateApp.close();
  });

  it('responds with RATE_LIMITED for 429 errors without capturing to Sentry', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('Rate limit exceeded, retry in 30') as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 429;
      error.code = 'RATE_LIMITED';
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(429);
    const body = JSON.parse(response.body) as { error: string; message: string };
    expect(body.error).toBe('RATE_LIMITED');
    expect(body.message).toBe('Rate limit exceeded, retry in 30');
    // 429s are operational events, not exceptions
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('falls back to a generic message when 429 error has no message', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('') as Error & { statusCode?: number };
      error.statusCode = 429;
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(429);
    const body = JSON.parse(response.body) as { message: string };
    expect(body.message).toBe('Rate limit exceeded');
  });

  it('responds with 413 for Fastify body-limit parser errors without capturing to Sentry', async () => {
    setupSentryErrorHandler(app);

    app.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: 8 },
      (_request, body, done) => {
        done(null, JSON.parse(body as string));
      }
    );
    app.post('/test', async () => ({ ok: true }));

    const response = await app.inject({
      method: 'POST',
      url: '/test',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ value: 'too large' }),
    });

    expect(response.statusCode).toBe(413);
    const body = JSON.parse(response.body) as {
      error: { code: string; message: string };
    };
    expect(body.error.code).toBe('INVALID_REQUEST');
    expect(body.error.message).toBe('Request body too large');
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles 404 routes without errors', async () => {
    setupSentryErrorHandler(app);

    const response = await app.inject({
      method: 'GET',
      url: '/nonexistent',
    });

    expect(response.statusCode).toBe(404);
    // 404s are not errors, so Sentry shouldn't be called
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles FST_ERR_CTP_INVALID_JSON_BODY error', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error: Partial<FastifyError> = new Error('Invalid JSON');
      error.code = 'FST_ERR_CTP_INVALID_JSON_BODY';
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles FST_ERR_CTP_EMPTY_JSON_BODY error', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error: Partial<FastifyError> = new Error(
        "Body cannot be empty when content-type is set to 'application/json'"
      );
      error.code = 'FST_ERR_CTP_EMPTY_JSON_BODY';
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles unsupported media type errors without capturing to Sentry', async () => {
    setupSentryErrorHandler(app);

    app.post(
      '/test',
      {
        schema: {
          body: {
            type: 'object',
            properties: {
              value: { type: 'string' },
            },
          },
        },
      },
      async () => ({ ok: true })
    );

    const response = await app.inject({
      method: 'POST',
      url: '/test',
      headers: { 'content-type': 'application/octet-stream' },
      payload: '{}',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles validation error with non-array validation property', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('Validation error') as Error & Partial<{ validation: unknown }>;
      // Validation property exists but is not an array
      error.validation = { some: 'object' };
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('handles error without validation property', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error: Partial<FastifyError> = new Error('Some other error');
      error.code = 'SOME_OTHER_CODE';
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('handles validation error with undefined instancePath', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('Validation error') as Error & {
        validation: { instancePath?: string; message?: string }[];
      };
      error.validation = [{ message: 'must be string' }];
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles validation error with undefined message', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('Validation error') as Error & {
        validation: { instancePath?: string; message?: string }[];
      };
      error.validation = [{ instancePath: '/field' }];
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles validation error with empty instancePath triggering required property regex', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('Validation error') as Error & {
        validation: { instancePath?: string; message?: string }[];
      };
      error.validation = [{ instancePath: '', message: "must have required property 'name'" }];
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles validation error with empty instancePath and undefined message', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('Validation error') as Error & {
        validation: { instancePath?: string; message?: string }[];
      };
      error.validation = [{ instancePath: '' }];
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('handles validation error with both instancePath and message undefined', async () => {
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      const error = new Error('Validation error') as Error & {
        validation: { instancePath?: string; message?: string }[];
      };
      error.validation = [{}];
      throw error;
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(400);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

describe('sanitizeHeaders (via error handler)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serializes only coarse diagnostic headers and fixed authentication markers', async () => {
    const setContext = vi.fn();
    vi.mocked(Sentry.withScope).mockImplementationOnce(((
      callback: (scope: { setTag: ReturnType<typeof vi.fn>; setContext: typeof setContext }) => void
    ) => {
      callback({ setTag: vi.fn(), setContext });
    }) as never);
    const app = Fastify({ logger: false });
    addMockFailMethod(app);
    setupSentryErrorHandler(app);
    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: {
        'content-type': 'application/json',
        'content-length': '0',
        authorization: 'Bearer authorization-canary',
        'x-internal-auth': 'internal-auth-canary',
        'x-conversation-assistant-deletion-token': 'deletion-token-canary',
        'x-request-id': 'request-id-canary',
        'x-custom-header': 'custom-header-canary',
        referer: 'https://example.test/referer-canary',
        'user-agent': 'user-agent-canary',
      },
    });

    expect(response.statusCode).toBe(500);
    expect(setContext).toHaveBeenCalledWith('request', {
      url: '/test',
      method: 'GET',
      headers: {
        'content-type': 'application/json',
        'content-length': '0',
        authorization: '[REDACTED]',
        'x-internal-auth': '[REDACTED]',
      },
    });
    const serializedPayload = JSON.stringify(setContext.mock.calls);
    expect(serializedPayload).not.toContain('x-conversation-assistant-deletion-token');
    expect(serializedPayload).not.toContain('deletion-token-canary');
    expect(serializedPayload).not.toContain('x-request-id');
    expect(serializedPayload).not.toContain('request-id-canary');
    expect(serializedPayload).not.toContain('x-custom-header');
    expect(serializedPayload).not.toContain('custom-header-canary');
    expect(serializedPayload).not.toContain('referer');
    expect(serializedPayload).not.toContain('referer-canary');
    expect(serializedPayload).not.toContain('user-agent');
    expect(serializedPayload).not.toContain('user-agent-canary');
    expect(serializedPayload).not.toContain('authorization-canary');
    expect(serializedPayload).not.toContain('internal-auth-canary');
  });

  // We can't directly test sanitizeHeaders since it's not exported,
  // but we can verify sensitive headers don't break the error handler

  it('handles requests with authorization header', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: { authorization: 'Bearer secret-token' },
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with x-internal-auth header', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: { 'x-internal-auth': 'secret' },
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with cookie header', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: { cookie: 'session=secret' },
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with x-api-key header', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: { 'x-api-key': 'secret-key' },
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with apikey header', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: { apikey: 'secret-key' },
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with array header values', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: { accept: ['application/json', 'text/plain'] },
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with empty array header values', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async (request) => {
      (request.headers as Record<string, string | string[] | undefined>)['x-custom'] = [];
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with array header containing empty string at index 0', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async (request) => {
      (request.headers as Record<string, string | string[] | undefined>)['x-custom'] = [''];
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with array header containing undefined value', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async (request) => {
      (request.headers as Record<string, string | string[] | undefined>)['x-custom'] = [
        'value',
        undefined as unknown as string,
      ];
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with header key containing undefined value in array', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async (request) => {
      (request.headers as Record<string, string | string[] | undefined>)['x-custom'] = [
        undefined as unknown as string,
        'value',
      ];
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with array header with only empty strings', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async (request) => {
      (request.headers as Record<string, string | string[] | undefined>)['x-custom'] = ['', '', ''];
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with multiple array headers', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async (request) => {
      (request.headers as Record<string, string | string[] | undefined>)['accept'] = [
        'application/json',
        'text/html',
      ];
      (request.headers as Record<string, string | string[] | undefined>)['accept-encoding'] = [
        'gzip',
        'br',
      ];
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with no special headers', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
      headers: { 'content-type': 'application/json', 'user-agent': 'test' },
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with no headers', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('handles requests with header value explicitly set to undefined', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.get('/test', async (request) => {
      // Explicitly set a header value to undefined to test the else branch
      (request.headers as Record<string, string | string[] | undefined>)['x-undefined-header'] =
        undefined;
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'GET',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);
    expect(Sentry.withScope).toHaveBeenCalled();
  });

  it('passes request context to Sentry', async () => {
    const app = Fastify({ logger: false });
    setupSentryErrorHandler(app);

    app.post('/test', async () => {
      throw new Error('Test error');
    });

    const response = await app.inject({
      method: 'POST',
      url: '/test',
    });

    expect(response.statusCode).toBe(500);

    // Verify withScope was called (which sets the context)
    expect(Sentry.withScope).toHaveBeenCalledWith(expect.any(Function));
  });
});
