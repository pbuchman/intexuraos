import { z } from 'zod';
import { resolvePropagationHeaders } from './propagation.js';

type LogFn = (obj: object, msg?: string) => void;
type RequestBody = RequestInit['body'];

export interface InternalRequestLogger {
  warn: LogFn;
}

export interface InternalRequestConfig {
  baseUrl: string;
  path: string;
  method: string;
  token: string;
  logger: InternalRequestLogger;
  headers?: Record<string, string> | undefined;
  body?: RequestBody | undefined;
  jsonBody?: unknown;
  timeoutMs?: number | undefined;
  requestId?: string | undefined;
  skipSentry?: boolean | undefined;
  privateRequest?: boolean | undefined;
}

// Fetch cause objects may include addresses or arbitrary messages. Only retain known codes.
const NETWORK_CODES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
] as const;

function getNetworkCode(error: unknown): (typeof NETWORK_CODES)[number] | undefined {
  // Native fetch nests the socket code, while node-fetch exposes it directly.
  const failure = error as { cause?: { code?: unknown }; code?: unknown } | null;
  const causeCode = failure?.cause?.code ?? failure?.code;
  return NETWORK_CODES.find((code) => code === causeCode);
}

export type InternalTransportError =
  | { code: 'TIMEOUT'; message: string }
  | { code: 'NETWORK_ERROR'; message: string; networkCode?: (typeof NETWORK_CODES)[number] };

export type InternalTransportResult =
  | {
      ok: true;
      response: Response;
      body: unknown;
      rawText: string;
    }
  | {
      ok: false;
      error: InternalTransportError;
    };

export async function sendInternalRequest(
  cfg: InternalRequestConfig
): Promise<InternalTransportResult> {
  const timeoutMs = cfg.timeoutMs;
  const controller = new AbortController();
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          controller.abort();
        }, timeoutMs);

  let headers: Record<string, string> = {
    ...(cfg.headers ?? {}),
    'x-internal-auth': cfg.token,
  };

  let body: RequestBody | undefined = cfg.body;
  if (cfg.jsonBody !== undefined) {
    headers['content-type'] ??= 'application/json';
    body = JSON.stringify(cfg.jsonBody);
  }

  headers = resolvePropagationHeaders({
    headers,
    requestId: cfg.requestId,
  });

  const url = `${cfg.baseUrl.replace(/\/+$/, '')}${cfg.path}`;

  try {
    const response = await fetch(url, {
      method: cfg.method,
      headers,
      signal: controller.signal,
      ...(body !== undefined ? { body } : {}),
    });

    let rawText = '';
    let parsedBody: unknown = '';
    if (typeof response.text === 'function') {
      rawText = await response.text();
      parsedBody = rawText;
      if (rawText !== '') {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          parsedBody = rawText;
        }
      }
    } else if (typeof response.json === 'function') {
      parsedBody = await response.json();
      rawText = JSON.stringify(parsedBody);
    }

    return {
      ok: true,
      response,
      body: parsedBody,
      rawText,
    };
  } catch (err: unknown) {
    const error = err as { name?: string; message?: string } | null;
    const message = error?.message ?? (typeof err === 'string' ? err : 'unknown');
    if (error?.name === 'AbortError') {
      return {
        ok: false,
        error: {
          code: 'TIMEOUT',
          message: `Request exceeded ${String(timeoutMs)}ms`,
        },
      };
    }

    const networkCode = getNetworkCode(err);
    const diagnostics = networkCode === undefined ? {} : { networkCode };
    if (cfg.privateRequest === true) {
      cfg.logger.warn({ _skipSentry: true }, 'private internal-client network error');
    } else {
      cfg.logger.warn(
        {
          url: url.split(/[?#]/, 1)[0],
          ...diagnostics,
          ...(cfg.skipSentry === true ? { _skipSentry: true } : {}),
        },
        'internal-client network error'
      );
    }
    return {
      ok: false,
      error: {
        code: 'NETWORK_ERROR',
        message,
        ...diagnostics,
      },
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const health = z.object({ status: z.literal('ok'), serviceName: z.string() });

export async function isServiceReady(
  baseUrl: string,
  service: string,
  logger: InternalRequestLogger
): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/health`, {
      signal: AbortSignal.timeout(1500),
      redirect: 'error',
    });
    const body = health.safeParse(await response.json());
    if (response.ok && body.success && body.data.serviceName === service) return true;
    logger.warn({ _skipSentry: true, service, status: response.status }, 'Dependency not ready');
  } catch (error) {
    logger.warn(
      { _skipSentry: true, service, networkCode: getNetworkCode(error) },
      'Dependency health request failed'
    );
  }
  return false;
}
