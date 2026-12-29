import { afterEach, describe, expect, it } from 'vitest';
import { sentryPrompt } from '../../../services/prompts/sentry-prompt.js';
import type { SystemPromptParams } from '../../../services/prompts/prompt-shared.js';

const originalErrorHubHost = process.env['INTEXURAOS_ERROR_HUB_HOST'];

afterEach(() => {
  if (originalErrorHubHost === undefined) {
    delete process.env['INTEXURAOS_ERROR_HUB_HOST'];
  } else {
    process.env['INTEXURAOS_ERROR_HUB_HOST'] = originalErrorHubHost;
  }
});

describe('sentryPrompt evidence provider routing', () => {
  it('rejects a Legacy Sentry issue URL instead of using SaaS MCP or REST fallbacks', () => {
    process.env['INTEXURAOS_ERROR_HUB_HOST'] = 'home-dev.example.ts.net:8443';

    const prompt = sentryPrompt.build(buildParams('https://intexura.sentry.io/issues/123456/'));

    expect(prompt).toContain('Selected evidence MCP: none');
    expect(prompt).toContain('Do not query any evidence MCP');
    expect(prompt).not.toContain('SENTRY_AUTH_TOKEN');
    expect(prompt).not.toContain('Use only the `sentry` MCP for this task.');
    expect(prompt).not.toContain('Use only the `error_hub` MCP for SentryBox evidence.');
  });

  it('selects only the Error Hub MCP when the issue URL matches the configured host', () => {
    process.env['INTEXURAOS_ERROR_HUB_HOST'] = 'home-dev.example.ts.net:8443';

    const prompt = sentryPrompt.build(
      buildParams('https://home-dev.example.ts.net:8443/organizations/intexuraos/issues/1042/')
    );

    expect(prompt).toContain('Selected evidence MCP: `error_hub`');
    expect(prompt).toContain('Use only the `error_hub` MCP for SentryBox evidence.');
    expect(prompt).toContain('Use Linear MCP for the routed issue and gh for pull requests.');
    expect(prompt).not.toContain('Use only the `sentry` MCP for this task.');
    expect(prompt).toContain('SENTRY_EVIDENCE_UNAVAILABLE:');
    expect(prompt).toContain('get_issue_details');
    expect(prompt).toContain('search_issue_events');
    expect(prompt).toContain('linear.attempt_count');
    expect(prompt).toContain('github.attempt_N');
    expect(prompt).toContain('whatsapp.provider_code');
    expect(prompt).toContain('whatsapp.part_length');
    expect(prompt).toContain('Never replay a production write');
    expect(prompt).not.toContain('### Verify a prior fix');
    expect(prompt).toContain('state the confirmed operation');
    expect(prompt).toContain('Distinguish tool access failure from an accessible event');
    expect(prompt).toContain('Do not claim later synchronization recovery without evidence');
    expect(prompt).toContain('Do not invoke those functions');
    expect(prompt).not.toContain('GET /api/0/');
    expect(prompt).not.toContain('https://$ERROR_HUB_HOST');
    expect(prompt).toContain('### SentryBox Issue Context');
    expect(prompt).toContain('Fetch current SentryBox issue details');
    expect(prompt).toContain('- SentryBox:');
  });

  it('requires an independently reproduced, issue-specific change for a retry', () => {
    process.env['INTEXURAOS_ERROR_HUB_HOST'] = 'home-dev.example.ts.net:8443';
    const params = buildParams(
      'https://home-dev.example.ts.net:8443/organizations/intexuraos/issues/1042/'
    );
    const prompt = sentryPrompt.build({ ...params, isRetry: true });

    expect(prompt).toContain('### Verify a prior fix');
    expect(prompt).toContain('same repository');
    expect(prompt).toContain('exact Linear identifier');
    expect(prompt).toContain('affected release');
    expect(prompt).toContain('regression test');
    expect(prompt).toContain('verified earlier code change and PR');
    expect(prompt).toContain('exact SentryBox projectSlug/issueId');
    expect(prompt).toContain('Do NOT complete successfully without code changes and a GitHub PR.');
    expect(prompt).toContain('SENTRY_EVIDENCE_UNAVAILABLE:');
  });

  it.each([
    'https://untrusted.example.test/organizations/intexuraos/issues/1042/',
    'http://home-dev.example.ts.net:8443/organizations/intexuraos/issues/1042/',
    'https://other@home-dev.example.ts.net:8443/organizations/intexuraos/issues/1042/',
  ])('does not offer prior fix verification for an untrusted URL %s', (url) => {
    process.env['INTEXURAOS_ERROR_HUB_HOST'] = 'home-dev.example.ts.net:8443';
    const prompt = sentryPrompt.build({
      ...buildParams(url),
      isRetry: true,
    });

    expect(prompt).toContain('SENTRY_EVIDENCE_UNAVAILABLE: provider mismatch');
    expect(prompt).not.toContain('### Verify a prior fix');
  });

  it('does not route an unknown non-Sentry host to either MCP', () => {
    process.env['INTEXURAOS_ERROR_HUB_HOST'] = 'home-dev.example.ts.net:8443';

    const prompt = sentryPrompt.build(
      buildParams('https://untrusted.example.test/organizations/intexuraos/issues/1042/')
    );

    expect(prompt).toContain('Selected evidence MCP: none');
    expect(prompt).toContain('Do not query any evidence MCP');
  });

  it('keeps the completion contract unchanged', () => {
    process.env['INTEXURAOS_ERROR_HUB_HOST'] = 'home-dev.example.ts.net:8443';

    const prompt = sentryPrompt.build(
      buildParams('https://home-dev.example.ts.net:8443/organizations/intexuraos/issues/1042/')
    );

    expect(prompt).toContain(`SENTRY_AGENT_FINAL:
- outcome: <fixed|suppressed|failed>
- pr: <GitHub PR URL>
- sentry_issue: <SentryBox issue URL>
- linear_issue: <Linear issue URL>
- verification: <commands run and result>
- reproduction: <attempted reproduction evidence, or why reproduction was not feasible>
- suppression_rationale: <required when outcome=suppressed, otherwise n/a>
- failure_reason: <short structured reason when outcome=failed, otherwise n/a>
- summary: <concise bullet-point list, max 5-6 points>`);
  });

  it('renders safe placeholders when optional task and issue context are absent', () => {
    delete process.env['INTEXURAOS_ERROR_HUB_HOST'];

    const prompt = sentryPrompt.build({
      taskId: 'task_without_optional_context',
      linearIssueLabels: [],
      agentType: 'sentry',
    });

    expect(prompt).toContain('Selected evidence MCP: none');
    expect(prompt).toContain('- Organization: unknown');
    expect(prompt).toContain('- Linear: [INT-XXX](https://linear.app/pbuchman/issue/INT-XXX)');
    expect(prompt).not.toContain('Linear Issue:');
    expect(prompt).not.toContain('- IntexuraOS Code Task:');
    expect(prompt).toContain('- SentryBox: <SentryBox issue URL>');
  });
});

function buildParams(issueUrl: string): SystemPromptParams {
  return {
    taskId: 'task_sentry',
    linearIssueId: 'INT-200',
    linearIssueTitle: 'Fix captured exception',
    linearIssueLabels: ['bug', 'sentry'],
    workerType: 'codex-xhigh',
    agentType: 'sentry',
    sentryIssue: {
      organizationSlug: 'intexuraos',
      projectSlug: 'intexuraos-backend',
      projectId: '1',
      issueId: '1042',
      issueShortId: 'INTEXURA-HUB-1042',
      issueUrl,
      title: 'TypeError: Cannot read properties of undefined',
      action: 'triggered',
      eventId: '4f7a4f2c0e8e4c2a9c3d5e7f90123456',
      receivedAt: '2026-07-28T12:00:00.000Z',
    },
  };
}
