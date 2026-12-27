# SentryBox Code Task Automation

This runbook covers the Sentry-compatible SentryBox integration that turns
actionable issues into autonomous IntexuraOS code tasks. Legacy Sentry SaaS is
not an active event source or worker evidence provider.

The invariant is intentionally strict: a Sentry task cannot complete
successfully without a GitHub pull request. The PR must either fix the bug or
add code-level suppression for a report that is clearly not an application
error. Do not resolve this automation path by muting, ignoring, or resolving the
issue only in Sentry.

## Public Endpoint

Register the code-agent webhook URL with SentryBox:

| Environment           | Webhook URL                                                   |
| --------------------- | ------------------------------------------------------------- |
| Production            | `https://intexuraos.cloud/api/code/webhooks/sentry`           |

Forward actionable SentryBox events to production. Local tests use fixtures;
remove obsolete DEV forwarding entries while preserving stored signing secrets.

The compatibility route remains `/webhooks/sentry` and accepts SentryBox
deliveries with:

- `Sentry-Hook-Signature`: HMAC-SHA256 signature generated from the configured
  SentryBox webhook secret and the raw request body.
- `Sentry-Hook-Resource`: supported values are `issue` and `event_alert`.

SentryBox preserves this wire contract so the existing endpoint, payload parser,
and signature verification remain unchanged. The upstream protocol references
are:

- <https://docs.sentry.io/integrations/integration-platform/webhooks/>
- <https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/>

## SentryBox Setup

1. Retain the backend and web project definitions for both `dev` and `prod` in SentryBox.
2. Keep production forwarding pointed at its production endpoint. Keep DEV forwarding disabled
   unless the reviewed recovery procedure explicitly activates it.
3. Configure the webhook HMAC value to match
   `INTEXURAOS_SENTRY_WEBHOOK_SECRET` in that Code Agent environment.
4. Enable compatible `issue` and `event_alert` deliveries for new and regressed
   errors.
5. Keep SentryBox reachable from Code Workers only through the approved private
   network hostname.

`INTEXURAOS_SENTRY_WEBHOOK_SECRET` remains required because it verifies inbound
webhook authenticity. It is unrelated to worker-side evidence access and must
not be removed during the cutover.

## IntexuraOS Configuration

Code-agent requires:

| Variable | Purpose |
| --- | --- |
| `INTEXURAOS_SENTRY_WEBHOOK_SECRET` | Verifies `Sentry-Hook-Signature`. |
| `INTEXURAOS_SENTRY_AUTOMATION_USER_ID` | Code-agent user that owns automatically created Sentry tasks. |
| `INTEXURAOS_SENTRY_CODE_TASK_REPOSITORY` | Repository targeted by Sentry tasks. Defaults to `pbuchman/intexuraos`. |
| `INTEXURAOS_SENTRY_CODE_TASK_BASE_BRANCH` | Base branch for Sentry task PRs. Defaults to `development`. |

The orchestrator / worker runtime requires:

| Variable | Purpose |
| --- | --- |
| `INTEXURAOS_ERROR_HUB_HOST` | Private SentryBox `.ts.net:8443` host, injected into workers as `ERROR_HUB_HOST`. |
| `INTEXURAOS_ERROR_HUB_CONNECT_ADDRESS` | Home Dev worker bridge gateway. The orchestrator uses it only to map the configured Error Hub DNS hostname in new containers. |
| `INTEXURAOS_ERROR_HUB_TOKEN_FILE` | Protected raw worker token file for authenticated SentryBox. Only Sentry jobs for the configured HTTPS host get the read-only mount. |
| `LINEAR_API_KEY` | Existing Linear MCP credential used by the worker for the linked Linear issue. |

Home PROD receives and authenticates the webhook, so it loads
`INTEXURAOS_SENTRY_WEBHOOK_SECRET` and
`INTEXURAOS_SENTRY_AUTOMATION_USER_ID` through
`scripts/home-prod/load-secrets.sh`.

The home-dev orchestrator systemd environment sets
`INTEXURAOS_ERROR_HUB_HOST`. The worker image exposes only the `error_hub` MCP
for issue evidence. The bridge relay preserves the private HTTPS origin and TLS
certificate verification. The worker launcher checks for anonymous HTTP 401
before passing the bearer to the pinned MCP child. Readiness uses a separate
probe identity. See [credential setup and acceptance](../setup/11-claude-code-mcp-setup.md#worker-credentials).
Keep the webhook signing secret, worker token, readiness header and operator
session separate.

## Automation User And Worker Selection

1. Create or choose the code-agent user identified by
   `INTEXURAOS_SENTRY_AUTOMATION_USER_ID`.
2. Ensure that user has at least one enabled worker in Worker Settings.
3. Set the user's default Sentry worker type in the Worker Settings page, or via
   `PATCH /api/code/worker-settings/default-sentry-worker-type`.

Sentry tasks use `defaultSentryWorkerType`. They must not silently fall back to
the generic execution default unless `defaultSentryWorkerType` is intentionally
unset and the normal worker resolution fallback is desired for development.

## Expected Flow

1. SentryBox sends a signed `issue` or `event_alert` webhook to code-agent.
2. Code-agent verifies `Sentry-Hook-Signature`.
3. Code-agent parses the Sentry org, project, issue ID, issue URL, title,
   action, event ID when present, and received time.
4. Code-agent classifies the parsed delivery before reserving dedupe state.
   `issue.created`, `issue.regressed`, `issue.unresolved`, `issue.reopened`,
   and active `event_alert.triggered` deliveries are actionable. Lifecycle
   cleanup, assignment, terminal, unknown, and Sentry sample/test deliveries
   return `200` with an ignored message.
5. Code-agent persists an audit/dedupe record in `sentry-issue-events` only for
   actionable deliveries. Ignored deliveries do not reserve task dedupe state.
6. Duplicate deliveries for the same Sentry issue transition return success
   without creating another task. Later regressed or reopened transitions use a
   separate dedupe key so a resolved issue can create a new task when it becomes
   active again.
7. Before creating a Linear issue, code-agent checks Linear Agent and User
   Service health in parallel. Linking a checkpointed issue requires only
   Linear Agent. If a dependency is unavailable, code-agent releases the lease
   and returns HTTP 503. SentryBox retains the automatic delivery and backs off
   before retrying. A connection failure before title generation or a lost
   response during keyed issue creation also defers delivery. Retries reuse the
   original idempotency key. A completed task needs no readiness check.
8. Code-agent queues a CodeTask with `agentType: "sentry"` and the configured
   Sentry worker type.
9. The orchestrator dispatches the worker with Linear access and the private
   SentryBox hostname.
10. The worker uses only the `error_hub` MCP to fetch current issue details and
   recent events, attempts reproduction when feasible, and opens a PR.
11. Completion is rejected unless the worker reports a PR URL and the outcome is
    `fixed` or `suppressed`.

The task final result records the PR URL, Sentry issue URL, Linear issue ID,
outcome, and verification evidence.

## Verification

After changing the integration or its deployment config, run:

```bash
pnpm run ci:tracked
```

For the production acceptance check, preserve existing issues, events,
configuration, and keys. Do not clear stored records as part of acceptance.
Wait for a **natural** event. Do not inject an error, run a manual sync, or create
a manual repair task. Confirm one issue transition creates one task, then inspect
its evidence, review any justified PR, deploy it, and check two subsequent
scheduled synchronizations. No new event is not proof of a repaired automation.

Any cleanup is a separate operator procedure requiring explicit authorization,
a defined scope, a verified backup, and a restoration procedure; it is not a
prerequisite for this check.

Linear full-sync failures include the exact read in `operation` and
`linear.operation`, the total attempts in `linear.attempt_count`, and up to three
`linear.attempt_N` tags containing a safe outcome, duration in milliseconds, and
retry delay (zero on the terminal attempt). These tags survive SentryBox's
extra-data allowlist and appear in `get_issue_details`. The exception message
remains stable so timing changes do not split issue groups. Queries, variables,
credentials and response bodies are never included in this diagnostic context.

If supported evidence cannot justify a code change, the task stops with
`SENTRY_EVIDENCE_UNAVAILABLE` without automatic retry. Its reason must state the
confirmed failure and attempt evidence first, then the specific missing fact.
An accessible event showing upstream unavailability is different from failed
MCP access. Do not claim recovery without evidence, manufacture a PR, or suppress
an actual upstream error to pass the acceptance check.

An explicitly authorized diagnostic follow-up can improve evidence collection
without fixing or suppressing the original failure. Keep that follow-up separate
from completion of the original issue: do not close the issue or rewrite the
historical failed task as successful based on diagnostic improvements alone.

To test signature rejection locally, send the same payload with a bogus
`Sentry-Hook-Signature` and confirm code-agent returns `401`.

## Suppression Policy

Suppression is a code change, not a Sentry-side ignore. A suppression PR must
include:

- Sentry URL
- Linear issue
- why the report is clearly not an application error
- the code-level suppression change
- verification commands and results

If suppression is not justified, fix a demonstrated bug or stop with the concrete missing evidence.
