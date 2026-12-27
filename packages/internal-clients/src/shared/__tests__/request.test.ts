import { afterEach, describe, expect, it, vi } from 'vitest';
import { isServiceReady, sendInternalRequest } from '../request.js';

describe('sendInternalRequest', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls back to response.json() when response.text() is unavailable', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: vi.fn().mockResolvedValue({ success: true, data: { ok: true } }),
    } as unknown as Response);

    const result = await sendInternalRequest({
      baseUrl: 'https://service.example.com',
      path: '/internal/test',
      method: 'GET',
      token: 'secret',
      logger: { warn: () => undefined },
    });

    expect(fetchSpy).toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      response: expect.any(Object) as Response,
      body: { success: true, data: { ok: true } },
      rawText: JSON.stringify({ success: true, data: { ok: true } }),
    });
  });

  it('returns an empty rawText/body payload when neither text() nor json() is available', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 204,
      statusText: 'No Content',
    } as Response);

    const result = await sendInternalRequest({
      baseUrl: 'https://service.example.com',
      path: '/internal/test',
      method: 'GET',
      token: 'secret',
      logger: { warn: () => undefined },
    });

    expect(result).toEqual({
      ok: true,
      response: expect.any(Object) as Response,
      body: '',
      rawText: '',
    });
  });

  it.each([
    ['ECONNREFUSED', { networkCode: 'ECONNREFUSED' }, true],
    ['UNKNOWN', {}, true],
    ['ECONNREFUSED', { networkCode: 'ECONNREFUSED' }, false],
    ['UND_ERR_SOCKET', { networkCode: 'UND_ERR_SOCKET' }, false],
    ['ECONNREFUSED untrusted text', {}, false],
    [123, {}, false],
  ])('propagates only recognized fetch codes (%s, %j, direct %s)', async (code, diagnostics, direct) => {
    const cause = { code, message: 'private connection details', address: 'private address' };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      direct ? Object.assign(new Error('fetch failed'), { code }) : new TypeError('fetch failed', { cause })
    );
    const warn = vi.fn();

    const result = await sendInternalRequest({
      baseUrl: 'https://service.example.com',
      path: '/internal/test?value=private',
      method: 'GET',
      token: 'secret',
      logger: { warn },
    });

    expect(result).toStrictEqual({
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'fetch failed', ...diagnostics },
    });
    expect(warn.mock.calls).toStrictEqual([
      [
        { url: 'https://service.example.com/internal/test', ...diagnostics },
        'internal-client network error',
      ],
    ]);
  });

  it('keeps the warning private even when the network code is recognized', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
    );
    const warn = vi.fn();

    const result = await sendInternalRequest({
      baseUrl: 'https://service.example.com',
      path: '/internal/test',
      method: 'GET',
      token: 'secret',
      logger: { warn },
      privateRequest: true,
    });

    expect(result).toStrictEqual({
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'fetch failed', networkCode: 'ECONNRESET' },
    });
    expect(warn.mock.calls).toStrictEqual([
      [{ _skipSentry: true }, 'private internal-client network error'],
    ]);
  });

  it('uses thrown string values as network error messages', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw 'socket closed';
    });

    const result = await sendInternalRequest({
      baseUrl: 'https://service.example.com',
      path: '/internal/test',
      method: 'GET',
      token: 'secret',
      logger: { warn: () => undefined },
    });

    expect(result).toEqual({
      ok: false,
      error: {
        code: 'NETWORK_ERROR',
        message: 'socket closed',
      },
    });
  });
});

describe('isServiceReady', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires a healthy response from the expected service without credentials or redirects', async () => {
    const logger = { warn: vi.fn() };
    const probe = (): Promise<boolean> =>
      isServiceReady('http://linear.test/', 'linear-agent', logger);
    const healthy = { status: 'ok', serviceName: 'linear-agent' };
    const request = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(healthy))
      .mockResolvedValueOnce(Response.json(healthy, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...healthy, serviceName: 'other' }))
      .mockResolvedValueOnce(Response.json({ ...healthy, status: 'degraded' }))
      .mockResolvedValueOnce(new Response('invalid'));
    expect(await probe()).toBe(true);
    expect(request).toHaveBeenCalledWith('http://linear.test/health', {
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    for (let i = 0; i < 4; i++) expect(await probe()).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(4);
  });

  it('logs only a safe connection code on probe failure', async () => {
    const logger = { warn: vi.fn() };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('sensitive', { cause: { code: 'ECONNREFUSED' } })
    );
    expect(await isServiceReady('http://linear.test', 'linear-agent', logger)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      { service: 'linear-agent', networkCode: 'ECONNREFUSED', _skipSentry: true },
      'Dependency health request failed'
    );
  });
});
