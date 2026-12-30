const RETRYABLE_PRE_PROVIDER_FAILURES = new Set([
  'MAPPING_MISSING',
  'DISCONNECTED',
  'DELIVERY_DISABLED',
  'PROVIDER_REJECTED',
  'DELIVERY_AUTHORIZATION_UNAVAILABLE',
]);

// Reclaim before Pub/Sub exhausts five attempts, even with four 10-second backoffs.
export const TRANSCRIPTION_PREPARATION_LEASE_MS = 30_000;

export const TRANSCRIPTION_PREPARATION_FAILED = 'TRANSCRIPTION_PREPARATION_FAILED';

export function canRetryOutboundDelivery(idempotencyKey: string, failureCode: string): boolean {
  // Only part zero owns transcription preparation. Never rearm a failed transcription POST.
  if (idempotencyKey.startsWith('transcription:')) {
    return (
      failureCode === TRANSCRIPTION_PREPARATION_FAILED &&
      /^transcription:[a-f0-9]{64}:0$/u.test(idempotencyKey)
    );
  }
  return RETRYABLE_PRE_PROVIDER_FAILURES.has(failureCode);
}
