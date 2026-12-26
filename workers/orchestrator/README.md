# Orchestrator

Local worker orchestration service for code task execution.

## Overview

The orchestrator runs on local machines (Mac or VM) behind Cloudflare Tunnel. It receives task dispatch requests from `code-agent`, spawns Claude Code or Codex sessions in isolated Docker containers, and reports results via webhooks.

### Agent-Based Routing (Current)

Task dispatch is now agent-based (not phase-based):

- `pull_request`: PR/comment/review-triggered tasks
- `planning`: Linear issue tasks without `code-task`
- `execution`: Linear issue tasks with `code-task`

Prompts preserve `[WORKER-MODE]` and inject exactly one agent marker:

- `[AGENT:PLANNING]`
- `[AGENT:EXECUTION]`
- `[AGENT:PULL_REQUEST]`

Completion contracts use these final block names (no legacy fallback):

- `PLANNING_AGENT_FINAL`
- `EXECUTION_AGENT_FINAL`
- `PULL_REQUEST_AGENT_FINAL`

Planning Agent outcomes:

- `planned` -> orchestrator webhook `status=completed`
- `unclear` -> orchestrator webhook `status=failed` with `error.code=PLANNING_AGENT_UNCLEAR`

For all Planning Agent runs, orchestrator flattens verifier metadata into webhook `result` using `planning_*` fields. `code-agent` owns deterministic Linear mutations after receiving the webhook.

Execution Agent notes:

- `implemented` is sent as webhook `status=completed`
- Execution verification is semantic validation through OpenRouter (latest response first, prior responses fallback)
- Orchestrator flattens execution verifier metadata into webhook `result` using `execution_*` fields:
  - `execution_outcome_label`
  - `execution_superpowers_executing_plans_used`
  - `execution_superpowers_requesting_code_review_used`
  - `execution_trivial_task`
  - `execution_subagents`
  - `execution_review_iterations`
  - `execution_linear_issue_url`
- Ownership split:
  - Worker owns GitHub execution (code/tests/CI/PR/review loop)
  - `code-agent` owns deterministic Linear enforcement on successful execution callbacks (executed issue only)

```
code-agent (Cloud Run)
    |
    v POST /tasks (HMAC signed)
orchestrator (local)
    |
    +- TaskDispatcher: manages code-worker runtime sessions via Docker
    +- WorktreeManager: creates isolated git worktrees (source only, no deps)
    +- GitHubTokenService: manages GitHub App installation tokens
    +- WebhookClient: reports status to code-agent
    +- StatePersistence: survives restarts
```

## Endpoints

| Method    | Path                   | Auth                    | Description                                    |
| --------- | ---------------------- | ----------------------- | ---------------------------------------------- |
| POST      | `/tasks`               | HMAC + code-agent proof | Submit a task and persist its owner and worker |
| GET, HEAD | `/tasks/:id`           | Code-agent proof        | Read task ID and status                        |
| DELETE    | `/tasks/:id`           | Code-agent proof        | Cancel a task on its assigned worker           |
| GET       | `/health`              | None at origin          | Capacity, auth, applied types and watchdog     |
| PUT       | `/admin/worker-types`  | Method/path-bound HMAC  | Apply a revision-checked host selection        |
| POST      | `/admin/refresh-token` | HMAC                    | Force GitHub token refresh                     |
| POST      | `/admin/shutdown`      | HMAC                    | Graceful shutdown                              |

---

## Task authorization rollout

1. The application owner provisions a dedicated Ed25519 signing key through an approved application-managed secret mount. Code-agent reads an owner-only PKCS#8 PEM using `INTEXURAOS_TASK_ACCESS_SIGNING_KEY_PATH`. Home PROD mounts its root-provisioned key only in the separate code-agent systemd unit. Its shared PM2 user cannot load the signing identity. Use a private directory and a regular 0400 or 0600 file for a normal key mount. For a systemd credential mount on Linux, the loader also accepts the exact read-only ACL that grants the service UID access to its root-owned credential directory and file. The host module requires getfacl for this check. Provision the matching public SPKI PEM for each worker independently and check its fingerprint through the operator's trusted channel. Only code-agent needs the private key. The current package pins do not establish that either file exists.
2. For tasks dispatched before this release, put confirmed assignments in `legacy-worker-bindings.json` alongside the signing key, with the same owner-only permissions. Its JSON array contains objects with `ownerId`, `worker` (the historical worker name) and `audience` (the historical worker base URL, including any path prefix). Obtain these values from trusted assignment records. An absent entry blocks historical cancellation. New dispatches persist the exact audience on the code-agent record. User changes to a saved worker URL then require a new dispatch assignment.
3. Install the reviewed Home PROD launcher, user driver, boot validator and isolated code-agent module through the host installation procedure. The isolated candidate preflight opens the signing key and validates the historical mapping as the dedicated code-agent UID before stopping the previous process. Deploy code-agent first. It attaches a dedicated proof and the existing transport credentials to all cancellation paths. Older worker releases ignore this additional header. On each worker set `INTEXURAOS_TASK_ACCESS_PUBLIC_KEY_PATH` and `INTEXURAOS_TASK_ACCESS_AUDIENCE` to the reviewed public key and this worker's externally configured base URL. The Home Dev env generator accepts these two settings and pins the listener to `127.0.0.1`. Other installations may set `INTEXURAOS_ORCHESTRATOR_BIND_HOST` to the intended protected interface. Deploy the worker through its normal drain procedure.
4. Check local `/health`, the existing authorized worker probe, and rejection of unsigned synthetic task requests. Test positive reads and cancellation only with an explicitly disposable task. Signed GET returns only `taskId` and `status`. HEAD has its own method-bound proof. Code-agent's authenticated UI reads the owner's canonical record directly.

Each proof binds the task ID, owner, worker name, audience, HTTP method, route, request-body digest, issue time, and random nonce. The worker keeps consumed nonces under its persistent state directory for the 30-second validity window. For historical worker records it checks the original callback binding and owner assignment against the configured code-agent metadata endpoint. Unknown records and changed assignments deny access. A rollback to an older worker would reopen its unsigned origin routes. Preserve the trusted ingress boundary and loopback binding when recovering or rotating the app key.

## Per-host worker types

In **Settings → Code**, find this worker and open **Edit worker types**. For a Codex-only host, clear **Claude Code**, select **Codex** and optionally **Codex xhigh**, and choose **Save worker types**. The change takes effect when the host confirms it. All registrations pointing to this physical orchestrator then share that selection. A registration's main enable switch independently controls whether that user routes work here.

| Task types                             | CLI         | Credential source    |
| -------------------------------------- | ----------- | -------------------- |
| `auto` (Claude Auto), `opus`, `sonnet` | Claude Code | Claude OAuth         |
| `openrouter-free`                      | Claude Code | `OPENROUTER_API_KEY` |
| `codex`, `codex-xhigh`                 | Codex       | Codex worker session |

Code-agent sends the edit to the registered endpoint over Cloudflare Access with a signed management request. The host atomically stores the selection and revision in `~/.code-orchestrator/worker-types.json` and loads it before credential monitoring starts. A missing file enables the full catalog at revision zero. The panel acknowledges a save only after the host has applied it. A stale edit that would replace someone else's change returns a conflict. See the [worker settings API contract](../../docs/architecture/api-contracts.md#code-worker-types).

The dispatcher checks the type again before starting each attempt. A running attempt can finish. New task submissions and follow-ups for a disabled type receive HTTP 409 with reason `worker_type_disabled`. A retry that encounters the same policy also reports this reason. Code-agent can dispatch new work to a different eligible host. Re-enable an OAuth-backed type to resume Claude credential monitoring and expose the current state of the worker session. OpenRouter Free alone leaves Claude OAuth disabled.

If a follow-up was already accepted while an attempt was running, the original request has already returned. When the host subsequently blocks delivery, the task log records `worker_type_disabled` and the host keeps the queued messages with the session. The completed attempt keeps its result. After re-enabling the type, send the next message on that task to deliver the retained input in order.

Check the applied configuration on the host, including after a guarded restart:

```bash
curl --noproxy '*' -fsS http://127.0.0.1:8199/health |
  jq '{enabledWorkerTypes, workerTypesRevision, running,
       claude: .workerAuths.claude.status, codex: .workerAuths.codex.status,
       idleTicks: .credentialWatchdog.idleTicks, epoch: .logForwarderDrain.counterEpochId}'
```

For a Codex-only acceptance check, confirm Claude is `disabled` and Codex is `active`. Submit a Codex task and verify the task details show this worker and a running or completed attempt. Then, with the host idle, run the following on that host. It observes container creation events, including containers removed before the check finishes.

```bash
(
  set -eo pipefail
  health() { curl --noproxy '*' -fsS http://127.0.0.1:8199/health; }
  before=$(health)
  start=$(date +%s)
  end=$((start + 130))
  creates=$(docker events --since "$start" --until "$end" \
    --filter type=container --filter event=create --format '{{.Actor.Attributes.name}}' |
    awk '/^claude-cred-refresh-/ { n++ } END { print n+0 }')
  after=$(health)
  jq -ne --argjson a "$before" --argjson b "$after" --argjson creates "$creates" '
    ($b.credentialWatchdog.idleTicks - $a.credentialWatchdog.idleTicks) as $ticks |
    {idleTicks: $ticks, claudeRefreshCreates: $creates,
     passed: ($ticks >= 2 and $creates == 0 and
       $a.logForwarderDrain.counterEpochId == $b.logForwarderDrain.counterEpochId and
       $a.workerTypesRevision == $b.workerTypesRevision and
       $a.workerAuths.claude.status == "disabled" and $b.workerAuths.claude.status == "disabled")} |
    ., .passed'
)
```

## Environment Variables

The host renderer fetches one exact numeric DEV package version and merges its
validated env projection with repository-backed configuration. The systemd
service never receives the full host environment or Secret Manager access:
`scripts/generate-orchestrator-env.mjs` writes its strict mode-`0600` env file,
and the DEV package's GitHub App PEM is rendered to a protected host path.
`.envrc.local` is only for host-specific non-secret overrides.

Home Dev is a production-owned worker host. The generator pins the Code Agent
base to `https://intexuraos.cloud/api/code` and usage events to
`https://intexuraos.cloud/api/code/internal/webhooks/usage-events`; inherited
localhost or DEV URLs cannot override them. A task's `webhookUrl` remains the
authority for logs, lifecycle, metrics, compliance, status, and completion.
When present, it never silently switches to the fixed fallback: an invalid URL
fails closed and a valid non-canonical URL retains its callback owner.
The fixed `dev` environment/runtime values are legacy host and observability
tags only; see [the identity decision](../../docs/operations/orchestrator-identity-decision.md).

### Required (startup fails if missing)

| Variable                            | Source                    | Description                                                                                                        |
| ----------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `INTEXURAOS_REPOSITORY_URL`         | versioned config          | GitHub repo URL for clone/fetch                                                                                    |
| `INTEXURAOS_CODE_AGENT_URL`         | generator-fixed PROD URL  | Fallback `https://intexuraos.cloud/api/code`; a task callback remains authoritative                                |
| `INTEXURAOS_ORCHESTRATOR_SECRET`    | DEV projection            | HMAC signing secret                                                                                                |
| `INTEXURAOS_USAGE_WEBHOOK_URL`      | generator-fixed PROD URL  | `https://intexuraos.cloud/api/code/internal/webhooks/usage-events`                                                 |
| `INTEXURAOS_PROJECT_ID`             | generated                 | Retained GCP project metadata                                                                                      |
| `INTEXURAOS_ENVIRONMENT`            | generated                 | Fixed home-dev environment tag (`dev`)                                                                             |
| `INTEXURAOS_RUNTIME`                | generated                 | Fixed home-dev runtime tag (`dev`)                                                                                 |
| `INTEXURAOS_GITHUB_APP_ID`          | versioned config          | GitHub App ID                                                                                                      |
| `INTEXURAOS_GITHUB_INSTALLATION_ID` | versioned config          | GitHub App installation ID                                                                                         |
| `INTEXURAOS_INTERNAL_AUTH_TOKEN`    | DEV projection            | Service-to-service auth                                                                                            |
| `INTEXURAOS_LINEAR_API_KEY`         | DEV projection            | Linear API key (passed only to eligible workers)                                                                   |
| `INTEXURAOS_ERROR_HUB_HOST`         | `.envrc.local`            | Private SentryBox `.ts.net:8443` host for workers                                                                  |
| `INTEXURAOS_OPENROUTER_APP_API_KEY` | DEV projection            | OpenRouter worker and validation API key                                                                           |
| `GITHUB_APP_PRIVATE_KEY_PATH`       | rendered DEV file         | Mode-`0600` GitHub App PEM path                                                                                    |
| `GOOGLE_APPLICATION_CREDENTIALS`    | generator-fixed host path | `${HOME}/.config/intexuraos/home-orchestrator-sa-key.json`; dedicated Artifact Registry reader, never a DEV member |

### Optional

| Variable                                    | Default                                                  | Description                                                                                 |
| ------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `INTEXURAOS_REPOSITORY_PATH`                | `~/.code-orchestrator/repo`                              | Local repo clone path                                                                       |
| `INTEXURAOS_WORKER_CAPACITY`                | `3`                                                      | Max concurrent tasks                                                                        |
| `INTEXURAOS_CODE_WORKER_IMAGE`              | `.../code-worker:latest`                                 | Worker image reference (tag or digest)                                                      |
| `INTEXURAOS_ERROR_HUB_CONNECT_ADDRESS`      | Unset outside the Home Dev renderer                      | Map only the Error Hub DNS hostname to the Home Dev IPv6 bridge gateway `fd00:172:28::1`    |
| `INTEXURAOS_ERROR_HUB_TOKEN_FILE`           | Unset for legacy listeners                               | Protected raw worker token file for authenticated SentryBox                                 |
| `INTEXURAOS_ORCHESTRATOR_VALIDATION_MODELS` | `or:google/gemma-4-31b-it,or:deepseek/deepseek-v4-flash` | Comma-separated OpenRouter model list for completion verification and compliance validation |
| `INTEXURAOS_PRESERVE_WORKER_CONTAINERS`     | `1`                                                      | Keep worker containers after task completion for debugging                                  |
| `INTEXURAOS_GIT_USER_NAME`                  | Host `git config user.name`                              | Git author name for worker commits                                                          |
| `INTEXURAOS_GIT_USER_EMAIL`                 | Host `git config user.email`                             | Git author email for worker commits                                                         |
| `PORT`                                      | `8199`                                                   | HTTP server port                                                                            |
| `LOG_LEVEL`                                 | `info`                                                   | Pino log level                                                                              |

---

## Error Hub worker verification

The Home Dev renderer supplies `fd00:172:28::1` for
`INTEXURAOS_ERROR_HUB_CONNECT_ADDRESS`. New containers on `code-worker-net`
receive a hosts-file entry for the Error Hub DNS hostname. Workers keep
`ERROR_HUB_HOST` and its HTTPS port for TLS server name and certificate
verification. Generic installations use ordinary DNS when the setting is absent.

The authenticated listener requires a worker token and a separate verifier-only
readiness header. Only Sentry tasks with the configured HTTPS origin get a
read-only token mount. See [worker credential setup](../../docs/setup/11-claude-code-mcp-setup.md#worker-credentials).

At startup, the orchestrator atomically writes
`~/.code-orchestrator/error-hub-probe-runtime.json` with mode `0600`. It
contains schema version 1, the configured image reference and Error Hub route,
and the systemd invocation ID when available. A host monitor checks that
invocation ID against the running service and resolves the local image to an
immutable ID before starting the verifier. See the
[worker verification commands](../../docs/setup/11-claude-code-mcp-setup.md#verification).

## Local Development Setup

### Prerequisites

Node.js 22+, Docker, gcloud CLI, cloudflared. pnpm is needed for building, not at runtime.

### Steps

```bash
# 1. Clone and install
git clone https://github.com/pbuchman/intexuraos.git && cd intexuraos
pnpm install && pnpm build

# 2. Render one reviewed version. On home-dev, select the renderer credential
# for this command only; do not export it into .envrc or the systemd service.
SECRET_PACKAGE_GOOGLE_APPLICATION_CREDENTIALS=/home/pbuchman/.config/intexuraos/secret-renderer-sa-key.json \
  ./scripts/sync-secrets.sh --version <dev-numeric-version>
# Local Mac should instead use user ADC + impersonation of
# ixos-home-secret-renderer-dev.

# 3. Copy .envrc.local.example to .envrc.local and set only required host paths/
# URLs. Do not copy package values or an operator/provisioner credential into it.

# 4. Reload env
direnv allow

# 5. Create directories
mkdir -p ~/.code-orchestrator/logs ~/code-workers/worktrees

# 6. Start orchestrator (dev mode with hot-reload)
pnpm --filter orchestrator dev

# 7. Verify
curl http://localhost:8199/health
```

---

## Running as a Service (Production)

### Build

```bash
pnpm --filter orchestrator build
```

Creates `workers/orchestrator/dist/index.js` — bundled ESM with all workspace dependencies.

### systemd Setup (Linux — home-dev VM)

The orchestrator runs as a systemd template service. The service file lives at `/etc/systemd/system/intexuraos-orchestrator@.service` and uses `%i` for the username.

**Key details:**

- Runs `node dist/index.js` from `~/deploy/intexuraos/workers/orchestrator/`
- Env vars loaded from mode-600 `~/.code-orchestrator/env` (strict generated allowlist)
- Auto-restarts on failure (`Restart=on-failure`, `RestartSec=10`)
- Rate-limited to 5 restarts per 5 minutes (`StartLimitBurst=5`, `StartLimitIntervalSec=300`)
- Logs to journald (`journalctl -u intexuraos-orchestrator@pbuchman`)

#### Service Operations

```bash
# Check status
sudo systemctl status intexuraos-orchestrator@pbuchman

# View logs (live)
journalctl -u intexuraos-orchestrator@pbuchman -f

# View recent logs
journalctl -u intexuraos-orchestrator@pbuchman --no-pager -n 50

# Stop (prevents auto-restart)
sudo systemctl stop intexuraos-orchestrator@pbuchman

# Start
sudo systemctl start intexuraos-orchestrator@pbuchman

# Health check
curl -s http://localhost:8199/health | jq .
```

#### Rebuilding and Deploying Changes

The production-owned Home Dev worker runs from a built artifact and does not auto-rebuild on code
changes. A push to `development` neither deploys nor restarts it. Activate an exact reviewed artifact with the host repository’s
`intexuraos-orchestrator-zero-work-restart` helper. It freezes admission and
requires no active tasks or pending callbacks before restarting:

```bash
# 1. In the staged checkout, prove and build the exact reviewed artifact
cd ~/deploy/intexuraos
test "$(git rev-parse HEAD)" = "<reviewed-40-character-sha>"
pnpm build   # builds shared packages
pnpm --filter @intexuraos/orchestrator build

# 2. Use the host-owned helper with the reviewed artifact and its health checks.
# See pbuchman-dev machine-setup instructions for the exact invocation.

# 3. Verify
curl -s http://localhost:8199/health | jq .
```

Do not use a webhook handler or an unreviewed live-checkout rebuild as a deployment path.

#### Local Development (Developer Host Only)

Do not replace the production-owned Home Dev service with a hot-reload process. On a developer
machine, run the orchestrator from the local checkout instead:

```bash
# 1. Load a local development projection
cd <local-intexuraos-checkout>
set -a && source ~/.code-orchestrator/env && set +a

# 2. Run with tsx watch
pnpm --filter orchestrator dev
```

#### Updating Runtime Configuration Or Secrets

The orchestrator env file and GitHub App PEM are not auto-synced. Regenerate
them after a versioned configuration change or DEV package promotion:

```bash
# 1. Fetch/validate one exact DEV version and render the host projection
cd ~/deploy/intexuraos
SECRET_PACKAGE_GOOGLE_APPLICATION_CREDENTIALS="$HOME/.config/intexuraos/secret-renderer-sa-key.json" \
  ./scripts/sync-secrets.sh --version <dev-numeric-version>

# 2. Source .envrc plus the final .envrc.local overrides and generate only the
# orchestrator allowlist. The generator writes atomically with mode 0600.
direnv exec . node scripts/generate-orchestrator-env.mjs \
  --output "$HOME/.code-orchestrator/env"

# 3. Verify the PEM/env owners and modes without printing content, then restart
stat -c '%U:%G %a %n' \
  "$HOME/.code-orchestrator/env" \
  "$HOME/.code-orchestrator/github-app.pem"
sudo systemctl restart intexuraos-orchestrator@pbuchman
curl -fsS http://localhost:8199/health | jq .
```

The orchestrator reads the rendered files only. Its principal must fail any
direct Secret Manager access attempt. Start one code-worker canary, confirm its
environment/file names match the task allowlist and it cannot access Secret
Manager, then replace remaining workers. Do not print worker environment values.
The generator always replaces any inherited `GOOGLE_APPLICATION_CREDENTIALS`
with `${HOME}/.config/intexuraos/home-orchestrator-sa-key.json`; that dedicated
identity can only pull from the DEV Artifact Registry repository. It is a host
bootstrap file, is never packaged, and is never forwarded to a code worker.
The generator likewise replaces inherited Code Agent and usage-event URLs with
their exact production values; do not edit the generated environment by hand.

#### Full Recovery (from scratch)

If the orchestrator needs to be set up from zero on a new machine:

```bash
# 1. Create directories
mkdir -p ~/.code-orchestrator/secrets ~/.code-orchestrator/logs
mkdir -p ~/code-workers/worktrees

# 2. Clone orchestrator repo
git clone git@github.com:pbuchman/intexuraos.git ~/.code-orchestrator/repo

# 3. Build
cd ~/deploy/intexuraos
pnpm install && pnpm build && pnpm --filter orchestrator build

# 4. Set up Docker worker network
bash scripts/setup-worker-network.sh
sudo iptables -I DOCKER-USER -d 169.254.169.254 -j DROP  # block cloud metadata

# 5. Create env file (see "Updating Secrets" above)

# 6. Bootstrap the separate Claude worker session (Anthropic OAuth)
workers/orchestrator/scripts/claude-login.sh
# Inside the container: claude login, complete the owner login, then exit.

# Optional: bootstrap shared Codex auth for code-worker
workers/orchestrator/scripts/codex-login.sh

# 7. Install systemd service
sudo cp ~/personal/pbuchman-dev/machine-setup/config/intexuraos-orchestrator.service \
     /etc/systemd/system/intexuraos-orchestrator@.service
sudo systemctl daemon-reload
sudo systemctl enable intexuraos-orchestrator@pbuchman
sudo systemctl start intexuraos-orchestrator@pbuchman

# 8. Verify
curl -s http://localhost:8199/health | jq .
```

### LaunchAgent Setup (macOS Auto-start)

Create `~/Library/LaunchAgents/com.intexuraos.orchestrator.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.intexuraos.orchestrator</string>
    <key>ProgramArguments</key>
    <array>
        <string>/opt/homebrew/bin/node</string>
        <string>/Users/YOUR_USERNAME/path/to/intexuraos/workers/orchestrator/dist/index.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/Users/YOUR_USERNAME/path/to/intexuraos</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/YOUR_USERNAME/.code-orchestrator/logs/orchestrator.out.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/YOUR_USERNAME/.code-orchestrator/logs/orchestrator.err.log</string>
</dict>
</plist>
```

### Managing the macOS Service

```bash
launchctl load ~/Library/LaunchAgents/com.intexuraos.orchestrator.plist    # Start
launchctl unload ~/Library/LaunchAgents/com.intexuraos.orchestrator.plist  # Stop
launchctl list | grep orchestrator                                          # Status
```

---

## HMAC Signing

The orchestrator secret is used for request signing between code-agent and orchestrator:

1. **Generate:** `openssl rand -hex 32`
2. **Store in two places:**
   - host-rendered DEV projection: `INTEXURAOS_ORCHESTRATOR_SECRET`
   - IntexuraOS UI: Worker Settings -> your worker -> `dispatchSigningSecret`

Both must match or task dispatch fails signature verification.

### GitHub Private Key

The GitHub App private key is rendered from the exact DEV package version to
`~/.code-orchestrator/github-app.pem` as mode `0600` before startup. The
orchestrator reads that path and never calls Secret Manager. Rotate it by
publishing a complete DEV candidate, canarying token issuance, promoting the
numeric version, and retaining the prior package version for package-wide
rollback.

---

## Cloudflare Tunnel & Access

The tunnel routes `cc-mac.intexuraos.cloud` -> `localhost:8199`, protected by Cloudflare Access.

### Check Tunnel Status

```bash
ps aux | grep cloudflared
```

### Testing Connectivity

**Local (no Cloudflare):**

```bash
curl http://localhost:8199/health
```

**Via tunnel (requires Cloudflare Access token):**

```bash
curl -H "CF-Access-Client-Id: <client-id>" \
     -H "CF-Access-Client-Secret: <secret>" \
     https://cc-mac.intexuraos.cloud/health
```

Without the `CF-Access-*` headers, you'll get a 403 Forbidden response.

### How code-agent Authenticates

The code-agent reads Cloudflare Access credentials from Firestore worker settings:

- `cfAccessClientId` - Service token client ID
- `cfAccessClientSecret` - Service token secret

These are configured per-worker in IntexuraOS -> Settings -> Worker Configuration.

### Install Tunnel

```bash
brew install cloudflared && sudo cloudflared service install
```

---

## Worker Auth

### Claude Auth (Anthropic Max Subscription)

The orchestrator uses Claude Code OAuth credentials (Max subscription) instead of a static API key.

Bootstrap or renew the separate worker session from the deployment checkout:

```bash
workers/orchestrator/scripts/claude-login.sh
```

Inside the container, run `claude login`, complete the supported owner login
flow, then exit. The script mounts `~/.code-orchestrator/claude-creds` at
`/home/claude/.claude` and runs as the host user's UID/GID. Credentials are
stored in `~/.code-orchestrator/claude-creds/.credentials.json`.

When at least one selected type uses Claude OAuth, the orchestrator:

- Reads the shared worker credentials at startup and reloads them every minute.
- Checks every minute for tokens within five minutes of expiry; refresh waits
  until task workers are idle.
- Pulls and resolves the configured image through the existing registry contract
  before starting the refresh container.
- Lets Claude CLI refresh the shared worker store through its mounted directory.
- Reports authentication state through `/health`; dispatch checks require active
  Claude authorization.

**Credential isolation:** Task and refresh containers mount the shared worker
store at `/home/claude/.claude`. The primary host session in `~/.claude` is a
separate credential domain. Never copy its credentials into the worker store.

**Re-authentication:** If worker refresh is rejected, rerun
`workers/orchestrator/scripts/claude-login.sh` and complete `claude login` inside
its container. The running orchestrator reloads the store automatically; verify
`workerAuths.claude.status` is `active` before dispatching Claude tasks.

### Codex Auth

Codex uses a separate shared auth file mounted into code-worker containers. Bootstrap it with:

```bash
workers/orchestrator/scripts/codex-login.sh
```

Inside the container, run `codex login --device-auth` and complete the ChatGPT device-auth flow.

This writes shared auth to `~/.code-orchestrator/codex-auth/auth.json`.

The refresh container uses the same registry image resolver as task workers.
If the worker session is revoked, repeat this worker login flow. Keep the primary
host's `~/.codex` session separate; never copy its authentication into this store.
The running orchestrator reloads worker authentication every minute.

Check worker auth status: `curl http://localhost:8199/health | jq .workerAuths`

#### Health Endpoint Examples

**Healthy (worker auth active):**

```json
{
  "status": "ready",
  "capacity": 2,
  "running": 0,
  "available": 2,
  "githubTokenExpiresAt": "2026-02-13T14:30:00.000Z",
  "workerAuths": {
    "claude": {
      "status": "active",
      "authMode": "oauth",
      "refreshSupported": true,
      "expiresAt": "2026-02-13T18:00:00.000Z",
      "expiresInMinutes": 210,
      "subscriptionType": "max"
    },
    "codex": {
      "status": "active",
      "authMode": "chatgpt",
      "refreshSupported": true,
      "expiresAt": "2026-02-13T17:40:00.000Z",
      "expiresInMinutes": 190,
      "lastRefreshAt": "2026-02-13T14:25:00.000Z"
    }
  }
}
```

**Degraded (one provider expired, awaiting refresh):**

```json
{
  "workerAuths": {
    "claude": {
      "status": "expired",
      "authMode": "oauth",
      "refreshSupported": true,
      "message": "Access token expired - awaiting refresh"
    },
    "codex": {
      "status": "active",
      "authMode": "chatgpt",
      "refreshSupported": true
    }
  }
}
```

**Not configured (provider auth missing):**

```json
{
  "workerAuths": {
    "claude": {
      "status": "active",
      "authMode": "oauth",
      "refreshSupported": true
    },
    "codex": {
      "status": "not_configured",
      "authMode": null,
      "refreshSupported": false,
      "message": "Codex auth not found"
    }
  }
}
```

---

## Container Cleanup Cron

The orchestrator's in-process `cleanupOrphanedContainers()` removes stale containers on startup, but containers can also accumulate between restarts (e.g., orchestrator crash, long-running preserved containers). A cron-based cleanup script provides continuous garbage collection of exited `code-worker-*` containers older than a configurable retention period.

### Scripts

| File                                                       | Purpose                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------- |
| `workers/scripts/cleanup-containers.sh`                    | Main cleanup script — deletes exited containers past age  |
| `workers/scripts/test-container-cleanup.sh`                | Integration test suite (T1–T12) using real Docker         |
| `workers/scripts/cloud.intexuraos.container-cleanup.plist` | macOS LaunchAgent (6-hour interval)                       |
| `workers/scripts/container-cleanup.service`                | Linux systemd oneshot service                             |
| `workers/scripts/container-cleanup.timer`                  | Linux systemd timer (6-hour interval)                     |
| `workers/scripts/provision-cleanup-cron.sh`                | VM provisioning helper (copies script + installs systemd) |

### How It Works

1. Lists all Docker containers matching the `CONTAINER_PREFIX` (default: `code-worker-`)
2. Skips **running** containers unconditionally (never killed)
3. Skips containers younger than `RETENTION_DAYS` (default: 1 day)
4. Re-checks container state immediately before removal (TOCTOU protection)
5. Removes eligible containers with `docker rm` (no `-f` flag — running containers fail safely)
6. Queries the orchestrator `/health` endpoint (best-effort, falls back to age-based cleanup)

### Configuration

All via environment variables (all optional):

| Variable           | Default                 | Description                   |
| ------------------ | ----------------------- | ----------------------------- |
| `CONTAINER_PREFIX` | `code-worker-`          | Docker name prefix to match   |
| `RETENTION_DAYS`   | `1`                     | Age threshold in days         |
| `DRY_RUN`          | `false`                 | Set to `true` to preview only |
| `LOG_FILE`         | (stdout)                | Path to log file              |
| `ORCHESTRATOR_URL` | `http://localhost:8199` | Base URL of the orchestrator  |

### macOS Setup (LaunchAgent)

```bash
# 1. Copy the plist
cp workers/scripts/cloud.intexuraos.container-cleanup.plist \
   ~/Library/LaunchAgents/cloud.intexuraos.container-cleanup.plist

# 2. Edit the script path (ProgramArguments[1]) to your local path

# 3. Load
launchctl load ~/Library/LaunchAgents/cloud.intexuraos.container-cleanup.plist

# 4. Verify
launchctl list | grep intexuraos

# Unload
launchctl unload ~/Library/LaunchAgents/cloud.intexuraos.container-cleanup.plist
```

### Linux Setup (systemd)

**Automated provisioning:**

```bash
sudo ./workers/scripts/provision-cleanup-cron.sh
```

This copies the cleanup script to `/opt/intexuraos/workers/scripts/`, installs the systemd service and timer, configures logrotate, and enables the timer.

**Manual setup:**

```bash
sudo cp workers/scripts/cleanup-containers.sh /opt/intexuraos/workers/scripts/
sudo chmod +x /opt/intexuraos/workers/scripts/cleanup-containers.sh
sudo cp workers/scripts/container-cleanup.service /etc/systemd/system/
sudo cp workers/scripts/container-cleanup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now container-cleanup.timer

# Verify
systemctl list-timers container-cleanup.timer --no-pager

# Manual run
sudo systemctl start container-cleanup.service

# Logs
cat /var/log/intexuraos/container-cleanup.log
```

### Running Tests

```bash
./workers/scripts/test-container-cleanup.sh         # All tests
./workers/scripts/test-container-cleanup.sh T5       # Single test
```

Requires Docker. T1 (no-Docker graceful exit) runs without Docker; T2–T12 are skipped if Docker is unavailable.

---

## Testing

```bash
pnpm test         # Unit tests only
pnpm test:e2e     # E2E container tests (requires Docker)
pnpm test:watch   # Watch mode
pnpm typecheck    # Type checking
```

### E2E Prerequisites

| Requirement    | Check Command                           | Install                           |
| -------------- | --------------------------------------- | --------------------------------- |
| Docker daemon  | `docker info`                           | Docker Desktop                    |
| Docker network | `./scripts/setup-worker-network.sh`     | Same command creates or validates |
| Test image     | `docker image inspect code-worker:test` | See below                         |

```bash
# Setup
./scripts/setup-worker-network.sh
cd docker/code-worker && docker build -t code-worker:test -f Dockerfile.test .
cd ../../workers/orchestrator && pnpm test:e2e
```

---

## Directory Structure

```
~/code-workers/
+-- worktrees/              # Git worktrees for tasks (auto-created)

~/.code-orchestrator/
+-- claude-creds/
|   +-- .credentials.json   # Separate Claude worker session
+-- codex-auth/
|   +-- auth.json           # Separate Codex worker session
+-- github-app.pem          # GitHub App private key (host-rendered DEV projection)
+-- state.json              # Task state (auto-created)
+-- github-token            # Current GitHub token (auto-created)
+-- secrets/                # Per-task secrets (auto-created)
+-- logs/
    +-- {taskId}.log        # Per-task logs
```

---

## Troubleshooting

| Issue                               | Fix                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| Missing `INTEXURAOS_REPOSITORY_URL` | Validate `config/environments/common.json`, then rerun sync and generator                    |
| 502 from tunnel                     | Orchestrator not running: `pnpm --filter orchestrator dev`                                   |
| HMAC signature mismatch             | `dispatchSigningSecret` in UI must match `INTEXURAOS_ORCHESTRATOR_SECRET`                    |
| DEV package render failed           | Verify external renderer identity, numeric version, CRC/schema, and manifest                 |
| GitHub App PEM missing              | Re-render the same DEV version; verify mode `0600`; do not fetch in process                  |
| Tests skipped                       | Check E2E prerequisites above                                                                |
| "Network not found"                 | `./scripts/setup-worker-network.sh`                                                          |
| "Image not found"                   | `docker build -t code-worker:test -f Dockerfile.test .`                                      |
| Container name conflict             | `docker rm -f $(docker ps -aq --filter name=code-worker-)`                                   |
| OAuth credentials missing           | Run `workers/orchestrator/scripts/claude-login.sh`, then `claude login` inside the container |
| OAuth token expired                 | Observe automatic refresh; if rejected, renew through the separate worker login script       |

### Worker Image Policy

- Orchestrator pulls the worker image before each new task or authentication-refresh container.
- Pull failure is fail-fast (no cached-image fallback) to prevent stale runtime behavior.
- Startup logs include requested image ref and resolved digest.

## SentryBox investigations

The Sentry worker uses only `get_issue_details` and `search_issue_events` through
`error_hub`. SentryBox does not provide log search, traces or attachments.
Insufficient event evidence ends the task with `SENTRY_EVIDENCE_UNAVAILABLE`
without automatic retries. Runtime/provider failures retain the existing retry
policy; usage-limit messages retain the provider's reset time.
