import type { Logger } from '@intexuraos/common-core';
import type { UserServiceClient, UserServiceError } from '@intexuraos/internal-clients';

type Lookup = UserServiceClient['resolveGitHubUsername'];
type LookupResult = Awaited<ReturnType<Lookup>>;

// Cover a short service restart, without paying for a full retry sequence per PR.
// Four waits total 36 seconds. The client also bounds each read to two seconds.
const RETRY_DELAYS_MS = [1000, 3000, 8000, 24000];
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function attemptOutcome(error: UserServiceError): string {
  const status = error.statusCode;
  if (status === undefined) return error.networkCode ?? error.code;
  return status < 300 ? `HTTP_${String(status)}_INVALID_RESPONSE` : `HTTP_${String(status)}`;
}

/** One sequential push or reconciliation batch. Never cache OAuth tokens. */
export function createUsernameLookup(
  client: UserServiceClient,
  sleep: (ms: number) => Promise<void>,
  logger: Logger
): Lookup {
  // User-service queries the stored provider login with exact equality. After
  // a miss, an opened event with different capitalization may still match.
  const results = new Map<string, LookupResult>();
  const reported = new Set<string>();
  let outage: LookupResult | undefined;
  let retries = 0;

  return async (login) => {
    const previous = results.get(login) ?? outage;
    if (previous !== undefined) return previous;

    const attempts: Record<string, string> = {};
    for (let attempt = 1; ; attempt++) {
      const start = performance.now();
      const result = await client.resolveGitHubUsername(login);
      if (result.ok) {
        results.set(login, result);
        return result;
      }

      const { code, statusCode } = result.error;
      const transient =
        code === 'NETWORK_ERROR' ||
        (statusCode !== undefined && TRANSIENT_STATUSES.has(statusCode));
      const delay = transient ? RETRY_DELAYS_MS[retries] : undefined;
      const outcome = attemptOutcome(result.error);
      const duration = Math.round(performance.now() - start);
      attempts[`github.attempt_${String(attempt)}`] =
        `${outcome};duration_ms=${String(duration)};retry_delay_ms=${String(delay ?? 0)}`;
      if (delay !== undefined) {
        retries++;
        await sleep(delay);
        continue;
      }

      // An HTTP 502 can come from reading a single bad OAuth record. Keep
      // HTTP failures local to that login even when the retry budget is spent.
      if (code === 'NETWORK_ERROR') outage = result;
      results.set(login, result);
      if (!reported.has(outcome)) {
        reported.add(outcome);
        logger.warn(
          {
            code,
            operation: 'resolveGitHubUsername',
            ...(statusCode !== undefined && { statusCode }),
            _sentryTags: {
              'github.operation': 'resolveGitHubUsername',
              'github.attempt_count': String(attempt),
              'github.disposition': 'defer_to_next_reconcile',
              ...attempts,
            },
          },
          'Failed to resolve GitHub username for conflict detection'
        );
      }
      return result;
    }
  };
}
