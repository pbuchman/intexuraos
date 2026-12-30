import { expect, it, vi } from 'vitest';
import { buildServer } from '../server.js';

it('serves the system endpoints without a service container', async () => {
  vi.stubEnv('INTEXURAOS_INTERNAL_AUTH_TOKEN', 'test-only');
  const app = await buildServer();
  try {
    const spec = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(spec.statusCode).toBe(200);
    expect(spec.json()).toMatchObject({ info: { title: 'app-settings-service' } });

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok' });
    vi.stubEnv('INTEXURAOS_INTERNAL_AUTH_TOKEN', '');
    const unavailable = await app.inject({ method: 'GET', url: '/health' });
    expect(unavailable.statusCode).toBe(200);
    expect(unavailable.json()).toMatchObject({
      status: 'down',
      checks: expect.arrayContaining([expect.objectContaining({ name: 'secrets', status: 'down' })]),
    });
  } finally {
    vi.unstubAllEnvs();
    await app.close();
  }
});
