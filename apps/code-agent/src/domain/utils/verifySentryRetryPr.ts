import type { Logger } from '@intexuraos/common-core';
import type { UserServiceClient } from '@intexuraos/internal-clients';
import type { SentryIssueTaskContext } from '../models/sentryIssueEvent.js';
import type { GitHubPRClient } from '../ports/gitHubPRClient.js';
import { fetchGitHubToken } from './gitHubTokenResolver.js';
import { parseLinearIdentifierFromUrl } from './linearIdentifierParser.js';
import { parseOwnerRepo } from './parseOwnerRepo.js';

interface RetryPr {
  userId: string;
  repository: string;
  baseBranch: string;
  linearIssueId: string;
  sentryIssue: SentryIssueTaskContext;
  prUrl: string;
  linearUrl: string;
  userServiceClient: UserServiceClient;
  gitHubPRClient: GitHubPRClient;
  logger: Logger;
}

export type SentryVerification =
  | { ok: true; merged?: { mergedAt: Date; linearIssueId: string } }
  | { ok: false; code: string; message: string };

function reject(message: string): SentryVerification {
  return { ok: false, code: 'SENTRY_AGENT_ENFORCEMENT_FAILED', message };
}

/** A retry can finish after the merge webhook ran. Verify the PR against the
 * routed task, using a single GitHub snapshot for both identity and state. */
export async function verifySentryRetryPr(input: RetryPr): Promise<SentryVerification> {
  const { repository, linearIssueId, sentryIssue, prUrl, linearUrl } = input;
  const parsed = parseOwnerRepo(repository);
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/.exec(prUrl);
  if (
    parsed === null ||
    match?.[1] !== repository ||
    parseLinearIdentifierFromUrl(linearUrl) !== linearIssueId
  ) {
    return reject('Sentry retry requires the routed repository and Linear issue');
  }
  const unavailable = {
    ok: false,
    code: 'INTERNAL_ERROR',
    message: 'Cannot verify Sentry retry PR yet',
  } as const;
  const token = await fetchGitHubToken(input.userServiceClient, input.userId, input.logger);
  if (token === null) return unavailable;
  const number = Number(match[2]);
  const details = await input.gitHubPRClient.getPullRequestDetails(
    token,
    parsed.owner,
    parsed.repo,
    number
  );
  if (!details.ok) {
    return details.error.code === 'NOT_FOUND' ? reject('Sentry retry PR not found') : unavailable;
  }

  const pr = details.value;
  const evidence = pr.title + '\n' + (pr.body ?? '');
  const identifiers: string[] = evidence.toUpperCase().match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? [];
  if (
    pr.number !== number ||
    pr.baseBranch !== input.baseBranch ||
    !identifiers.includes(linearIssueId)
  ) {
    return reject('Sentry retry PR does not match the target branch and Linear issue');
  }
  if (pr.state === 'open') return { ok: true };

  // Public PRs can refer to an issue without disclosing a private provider host.
  const reference = sentryIssue.projectSlug + '/' + sentryIssue.issueId;
  const words = evidence.split(/[\s`()[\],;]+/);
  if (!words.includes(sentryIssue.issueUrl) && !words.includes(reference)) {
    return reject('Prior fix requires an exact Sentry issue reference');
  }
  if (pr.mergedAt === undefined || !(pr.mergedAt.getTime() > Date.parse(sentryIssue.receivedAt))) {
    return reject('Prior fix must be merged after the reported occurrence');
  }
  return { ok: true, merged: { mergedAt: pr.mergedAt, linearIssueId } };
}
