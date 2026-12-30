import type { LlmError } from '../../domain/research/ports/llmProvider.js';

export function mapToLlmError({ code, message }: { code: string; message: string }): LlmError {
  if (code === 'TIMEOUT' || code === 'INVALID_KEY' || code === 'RATE_LIMITED') {
    return { code, message };
  }
  return { code: 'API_ERROR', message };
}
