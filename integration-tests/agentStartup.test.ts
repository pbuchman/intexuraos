import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { listen, initServices } = vi.hoisted(() => ({ listen: vi.fn(), initServices: vi.fn() }));

vi.mock('../packages/infra-sentry/src/index.js', () => ({ initSentry: vi.fn() }));
vi.mock('../packages/llm-pricing/src/index.js', () => ({ installUsageSinkShutdownHandler: vi.fn() }));
vi.mock('../apps/bookmarks-agent/src/services.js', () => ({ initServices }));
vi.mock('../apps/calendar-agent/src/services.js', () => ({ initServices }));
vi.mock('../apps/notes-agent/src/services.js', () => ({ initServices }));
vi.mock('../apps/bookmarks-agent/src/server.js', () => ({ buildServer: () => ({ listen }) }));
vi.mock('../apps/calendar-agent/src/server.js', () => ({
  buildServer: () => ({ listen, log: { info: vi.fn() } }),
}));
vi.mock('../apps/notes-agent/src/server.js', () => ({ buildServer: () => ({ listen }) }));

const agents = [
  {
    name: 'bookmarks',
    start: () => import('../apps/bookmarks-agent/src/index.js'),
    port: 8080,
    settings: {
      gcpProjectId: 'test-project',
      webAgentUrl: 'https://web.example.com',
      internalAuthToken: 'test-only',
      bookmarkEnrichTopic: 'enrich',
      bookmarkSummarizeTopic: 'summarize',
      whatsappSendTopic: 'send',
    },
  },
  {
    name: 'calendar',
    start: () => import('../apps/calendar-agent/src/index.js'),
    port: 8125,
    settings: {
      userServiceUrl: 'https://users.example.com',
      whatsappServiceUrl: 'https://whatsapp.example.com',
      internalAuthToken: 'test-only',
      llmUsageServiceUrl: 'https://usage.example.com',
    },
  },
  {
    name: 'notes',
    start: () => import('../apps/notes-agent/src/index.js'),
    port: 8080,
    settings: { gcpProjectId: 'test-project' },
  },
];

describe.each(agents)('$name agent startup', ({ start, port, settings }) => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(process, 'on').mockReturnValue(process);
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('HOST', undefined);
    vi.stubEnv('INTEXURAOS_GCP_PROJECT_ID', 'test-project');
    vi.stubEnv('INTEXURAOS_INTERNAL_AUTH_TOKEN', 'test-only');
    vi.stubEnv('INTEXURAOS_AUTH_JWKS_URL', 'https://auth.example.com/keys');
    vi.stubEnv('INTEXURAOS_AUTH_ISSUER', 'https://auth.example.com');
    vi.stubEnv('INTEXURAOS_AUTH_AUDIENCE', 'test');
    vi.stubEnv('INTEXURAOS_SENTRY_DSN', 'test-only');
    vi.stubEnv('INTEXURAOS_WEB_AGENT_URL', 'https://web.example.com');
    vi.stubEnv('INTEXURAOS_USER_SERVICE_URL', 'https://users.example.com');
    vi.stubEnv('INTEXURAOS_WHATSAPP_SERVICE_URL', 'https://whatsapp.example.com');
    vi.stubEnv('INTEXURAOS_LLM_USAGE_SERVICE_URL', 'https://usage.example.com');
    vi.stubEnv('INTEXURAOS_OPENROUTER_APP_API_KEY', 'test-only');
    vi.stubEnv('INTEXURAOS_PUBSUB_WHATSAPP_SEND_TOPIC', 'send');
    vi.stubEnv('INTEXURAOS_PUBSUB_BOOKMARK_ENRICH', 'enrich');
    vi.stubEnv('INTEXURAOS_PUBSUB_BOOKMARK_SUMMARIZE', 'summarize');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('passes validated settings to the service and uses its default port', async () => {
    await start();
    expect(initServices).toHaveBeenCalledWith(settings);
    expect(listen).toHaveBeenCalledWith({ host: '0.0.0.0', port });
  });

  it('honors port and host overrides', async () => {
    vi.stubEnv('PORT', '9000');
    vi.stubEnv('HOST', '127.0.0.1');
    await start();
    expect(listen).toHaveBeenCalledWith({ host: '127.0.0.1', port: 9000 });
  });

  it('rejects missing project and empty authentication settings before startup', async () => {
    vi.stubEnv('INTEXURAOS_GCP_PROJECT_ID', undefined);
    vi.stubEnv('INTEXURAOS_AUTH_ISSUER', '');
    await expect(start()).rejects.toThrow(/INTEXURAOS_GCP_PROJECT_ID.*INTEXURAOS_AUTH_ISSUER/);
    expect(initServices).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });
});
