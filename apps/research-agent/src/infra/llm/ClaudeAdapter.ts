/**
 * Claude adapter implementing LlmResearchProvider.
 * Usage logging is handled by the client (packages/infra-claude).
 */

import { type ClaudeClient, createClaudeClient } from '@intexuraos/infra-claude';
import type { Logger, Result } from '@intexuraos/common-core';
import type { UsageSink } from '@intexuraos/llm-pricing';
import { researchPrompt, type ResearchContext } from '@intexuraos/llm-prompts';
import type {
  LlmError,
  LlmResearchProvider,
  LlmResearchResult,
  ResearchProviderCallOptions,
} from '../../domain/research/index.js';
import { mapToLlmError } from './mapToLlmError.js';

export class ClaudeAdapter implements LlmResearchProvider {
  private readonly client: ClaudeClient;
  private readonly model: string;
  private readonly logger: Logger;

  constructor(
    apiKey: string,
    model: string,
    userId: string,
    logger: Logger,
    usageSink: UsageSink
  ) {
    this.client = createClaudeClient({
      apiKey,
      model,
      userId,
      logger,
      usageSink,
    });
    this.model = model;
    this.logger = logger;
  }

  async research(
    prompt: string,
    ctx?: ResearchContext,
    options?: ResearchProviderCallOptions
  ): Promise<Result<LlmResearchResult, LlmError>> {
    const builtPrompt = researchPrompt.build({ userPrompt: prompt, ctx });
    this.logger.info({ model: this.model, promptLength: builtPrompt.length }, 'Claude research started');
    const researchOptions = {
      promptType: options?.promptType ?? 'research-web-search',
      ...(options?.researchId !== undefined && { correlation: { researchId: options.researchId } }),
    };
    const result = await this.client.research(builtPrompt, researchOptions);
    if (!result.ok) {
      const error = mapToLlmError(result.error);
      this.logger.error(
        { model: this.model, errorCode: error.code, errorMessage: error.message },
        'Claude research failed'
      );
      return { ok: false, error };
    }
    this.logger.info(
      { model: this.model, usage: result.value.usage },
      'Claude research completed'
    );
    return result;
  }
}
