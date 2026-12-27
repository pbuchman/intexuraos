import type { Logger } from '@intexuraos/common-core';
import { isServiceReady } from '@intexuraos/internal-clients';

// Linear Agent's own health checks do not cover the user-service LLM lookup.
export async function linearDependenciesReady(
  config: { linearAgentUrl: string; userServiceUrl: string },
  needsTitle: boolean,
  logger: Logger
): Promise<boolean> {
  const probes = [isServiceReady(config.linearAgentUrl, 'linear-agent', logger)];
  if (needsTitle) probes.push(isServiceReady(config.userServiceUrl, 'user-service', logger));
  return (await Promise.all(probes)).every(Boolean);
}
