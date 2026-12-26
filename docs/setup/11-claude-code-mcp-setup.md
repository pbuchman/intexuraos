# 11 - Claude Code MCP Setup

This guide configures Claude Code for Linear and the private SentryBox
compatibility API. Legacy Sentry SaaS credentials are not used.

## Prerequisites

- Node.js and npm are installed.
- The machine uses an approved route to the SentryBox worker listener. The
  direct Home Dev Tailscale UI on port 8443 is for operators.
- `LINEAR_API_KEY` is available for Linear operations.

Install the same pinned MCP client used by the Code Worker image:

```bash
npm install --global @sentry/mcp-server@0.37.0
sentry-mcp --version
# Run in the reviewed checkout. The worker image already includes this launcher.
install -d "$HOME/.local/bin"
install -m 0755 docker/code-worker/sentrybox-mcp.mjs "$HOME/.local/bin/sentrybox-mcp.mjs"
export PATH="$HOME/.local/bin:$PATH"
```

The reported version must be `0.37.0`. Do not use `npx`, `latest`, or install a
second version at task startup.

## Environment

| Variable         | Purpose                                      |
| ---------------- | -------------------------------------------- |
| `LINEAR_API_KEY` | Linear issue-management access               |
| `ERROR_HUB_HOST` | Private SentryBox `.ts.net:8443` host, without URL scheme |
| `ERROR_HUB_TOKEN_FILE` | Absolute path to a protected raw token for the worker listener |

For an approved local Claude installation, use a separate worker credential.

```bash
export LINEAR_API_KEY="lin_api_xxxxxxxxxxxxx"
export ERROR_HUB_HOST="home-dev.example.ts.net:8443"
export ERROR_HUB_TOKEN_FILE="$HOME/.config/intexuraos/sentrybox/local-mcp.token"
```

## Worker credentials

Use the SentryBox machine credential issuer to create independent credentials
and register their digests on the worker listener. Keep them outside Git under
`$HOME/.config/intexuraos/sentrybox`. The orchestrator account owns that
directory (mode `0700`) and both regular files (mode `0600`, one link each).
Use canonical absolute paths without symlinks. Each bearer is 32 random bytes
encoded as 43 unpadded base64url characters.

| File | Identity and format | Consumers |
| --- | --- | --- |
| `worker-mcp.token` | Dedicated `worker` identity, raw token followed by one LF | Sentry task containers and the verifier's MCP session |
| `probe-worker.header` | Separate `probe` credential with ID `probe-worker`, one `Authorization: Bearer` header followed by one LF | Verifier readiness checks only |

Set `INTEXURAOS_ERROR_HUB_TOKEN_FILE` in the host's `.envrc.local` and
[regenerate the orchestrator projection](../operations/runtime-configuration.md).
The orchestrator mounts only the worker file, read-only, for Sentry tasks
whose issue URL matches the configured HTTPS origin. It passes the in-container
path as `ERROR_HUB_TOKEN_FILE`. The launcher supplies `SENTRY_ACCESS_TOKEN`
only to the pinned MCP child. Other processes under the same UID in this task
can read the file. The job container is the isolation boundary.

Stage the new image and verifier together. Leave both file variables unset
while the legacy listener still allows anonymous readiness. Pause the timer
and drain old workers before switching. Activate the paths only with the
authenticated worker listener. A configured launcher requires anonymous HTTP
401 before using either credential. It refuses to fall back to legacy access.
The verifier then requires an authenticated worker readiness response.
For rotation, register the new digest, replace the file atomically, recreate
the affected containers, verify access and only then retire the prior digest.
Existing file mounts retain the old inode.

## Linear API key

1. Open [Linear Settings → API](https://linear.app/settings/api).
2. Create a personal API key named `Claude Code`.
3. Store it outside the repository and export it as `LINEAR_API_KEY`.

Personal Linear API keys inherit the account permissions. Never commit or log
the key.

## Project MCP configuration

The checked-in `.mcp.json` is the source of truth for Claude:

```json
{
  "mcpServers": {
    "linear": {
      "type": "sse",
      "url": "https://mcp.linear.app/sse",
      "headers": {
        "Authorization": "Bearer ${LINEAR_API_KEY}"
      },
      "timeoutMs": 60000
    },
    "error_hub": {
      "command": "sentrybox-mcp.mjs",
      "args": []
    }
  }
}
```

There must be no `sentry` server, `SENTRY_AUTH_TOKEN`, SaaS hostname, or runtime
package download in this file. The `error_hub` entry reads issue and event
evidence from SentryBox only.

## Verification

Check that variables are set without printing their values:

```bash
printf 'LINEAR_API_KEY=%s\n' "${LINEAR_API_KEY:+SET}"
printf 'ERROR_HUB_HOST=%s\n' "${ERROR_HUB_HOST:+SET}"
```

Then verify the registered servers:

```bash
claude mcp list
```

Expected servers are `linear` and `error_hub`. There must be no Legacy `sentry`
entry.

From a Claude session, test one known private SentryBox issue URL with
`error_hub` and list the Linear teams. The SentryBox request must stay on the
tailnet hostname.

Run the checked-in verifier as the orchestrator account on the worker host. Set the Error Hub hostname and
the ID of the existing local worker image. Home Dev also sets the bridge
gateway used by its orchestrator. Resolve the image ID from the same local
image reference configured in the running orchestrator.

```bash
export INTEXURAOS_ERROR_HUB_HOST="home-dev.example.ts.net:8443"
export INTEXURAOS_CODE_WORKER_IMAGE="$(docker image inspect --format '{{.Id}}' '<configured-local-worker-image>')"
export INTEXURAOS_ERROR_HUB_CONNECT_ADDRESS='fd00:172:28::1'
export INTEXURAOS_ERROR_HUB_TOKEN_FILE="$HOME/.config/intexuraos/sentrybox/worker-mcp.token"
export INTEXURAOS_ERROR_HUB_PROBE_HEADER_FILE="$HOME/.config/intexuraos/sentrybox/probe-worker.header"

pnpm --filter @intexuraos/orchestrator verify:error-hub-mcp \
  "https://home-dev.example.ts.net:8443/organizations/intexuraos/issues/<id>/" \
  "<event-id>"
```

The strict command reads the known event by ID, including its stack frame and
required metadata. It also verifies recent-event search, whose finite result page
can contain newer events without the retained original event. For a periodic
check, pass `--probe <issue-url>` to select
the current event from the MCP issue details and verify it appears in the MCP
event search. If the issue or event vanishes during that check, the verifier
reports `issue_not_found` after a verified HTTPS 404. Use `--transport-only`
when the store has no issue to select. It checks HTTPS readiness,
`initialize`, and `tools/list` and reports `businessAccess: false`.

Each mode validates the negotiated MCP protocol and advertised tools capability,
checks the baked `error_hub` configuration and verifies HTTPS against
the configured DNS hostname. The verifier runs one disposable, labeled
container on `code-worker-net` with `--pull=never`. It prints one JSON summary
with the mode and result. Failures exit nonzero and use fixed categories
without private issue data or child-process diagnostics.

## Troubleshooting

### `error_hub` does not start

```bash
command -v sentrybox-mcp.mjs
command -v sentry-mcp
sentry-mcp --version
printf 'ERROR_HUB_HOST=%s\n' "${ERROR_HUB_HOST:+SET}"
```

Reinstall exactly `@sentry/mcp-server@0.37.0` if the binary is absent or the
version differs.

### Connection refused or timeout

1. Confirm Tailscale is connected.
2. Open `https://home-dev.example.ts.net:8443/health/ready` from the same
   machine.
3. Confirm `ERROR_HUB_HOST` contains only the DNS hostname and port, with no
   scheme, path, credentials, or whitespace.

### Linear needs authentication

Verify `LINEAR_API_KEY` is exported and restart the Claude session after
changing it. SentryBox uses its own worker identity.

## Security rules

- Keep the Linear key outside tracked files and logs.
- Do not add a Sentry SaaS token or DSN to MCP configuration.
- Do not expose the private SentryBox UI or API outside Tailscale.
- Keep the MCP package pinned to the version exercised by CI and the Code
  Worker image.

## Quick checklist

```text
[ ] LINEAR_API_KEY is set
[ ] ERROR_HUB_HOST is home-dev.example.ts.net:8443 (replace with the configured hostname)
[ ] sentry-mcp reports 0.37.0
[ ] claude mcp list shows linear and error_hub only
[ ] a known SentryBox issue can be read through error_hub
[ ] no SENTRY_AUTH_TOKEN or Legacy sentry MCP entry remains
```

Related documentation:

- [Local development](./05-local-dev-with-gcp-deps.md)
- [Claude Code cloud development](./10-claude-code-cloud-dev.md)
- [SentryBox automation](../operations/sentry-code-task-automation.md)
