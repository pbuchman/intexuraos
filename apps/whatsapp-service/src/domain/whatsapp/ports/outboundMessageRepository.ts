/**
 * Outbound Message Repository Port.
 * Tracks sent WhatsApp messages for reply correlation.
 */
import type { Result } from '@intexuraos/common-core';
import type { WhatsAppError } from './repositories.js';

/**
 * Record of a sent outbound message.
 */
export interface OutboundMessage {
  /** WhatsApp message ID (wamid) */
  wamid: string;
  /** Correlation ID from the original send request */
  correlationId: string;
  /** User ID who received the message */
  userId: string;
  /** Text sent to the user, retained briefly for reply context */
  messageText?: string;
  /** Timestamp when the message was sent */
  sentAt: string;
  /** TTL for auto-cleanup (Unix timestamp) */
  expiresAt: number;
}

export type IdempotentDeliveryReserveResult =
  | Readonly<{
      ok: true;
      disposition:
        | 'acquired'
        | 'duplicate_in_flight'
        | 'duplicate_sent'
        | 'duplicate_ambiguous'
        | 'duplicate_failed';
    }>
  | Readonly<{
      ok: false;
      code: 'INVALID_INPUT' | 'CORRELATED_REPLAY_CONFLICT' | 'CORRUPT_RECEIPT' | 'PERSISTENCE_ERROR';
    }>;

export type IdempotentDeliveryMutationResult =
  | Readonly<{ ok: true; disposition: 'applied' | 'already_applied' }>
  | Readonly<{
      ok: false;
      code:
        | 'INVALID_INPUT'
        | 'NOT_FOUND'
        | 'CORRELATED_REPLAY_CONFLICT'
        | 'INVALID_STATE'
        | 'CORRUPT_RECEIPT'
        | 'PERSISTENCE_ERROR';
    }>;

export type OutboundDeliveryState =
  | Readonly<{ status: 'pending' | 'missing' }>
  | Readonly<{ status: 'sent'; acceptedAt: string }>
  | Readonly<{ status: 'ambiguous'; acceptedAt?: string | undefined }>
  | Readonly<{ status: 'failed'; failedAt: string; failureCode: string }>;

/**
 * Port for storing and retrieving outbound message records.
 */
export interface OutboundMessageRepository {
  /**
   * Save an outbound message record.
   * @param message - The outbound message to save
   */
  save(message: OutboundMessage): Promise<Result<void, WhatsAppError>>;

  /**
   * Find an outbound message by its wamid.
   * @param wamid - The WhatsApp message ID
   * @returns The outbound message or null if not found
   */
  findByWamid(wamid: string): Promise<Result<OutboundMessage | null, WhatsAppError>>;

  /**
   * Delete an outbound message by wamid.
   * @param wamid - The WhatsApp message ID
   */
  deleteByWamid(wamid: string): Promise<Result<void, WhatsAppError>>;

  reserveIdempotentDelivery(input: Readonly<{
    prepareBeforeSend?: boolean;
    userId?: string | undefined;
    idempotencyKey: string;
    payloadDigest: string;
    now: string;
    expiresAt: number;
  }>): Promise<IdempotentDeliveryReserveResult>;

  startPreparedDelivery(input: Readonly<{
    idempotencyKey: string;
    payloadDigest: string;
    userId: string;
    claimedAt: string;
    now: string;
  }>): Promise<IdempotentDeliveryMutationResult>;

  completeIdempotentDelivery(input: Readonly<{
    idempotencyKey: string;
    payloadDigest: string;
    outboundMessage: OutboundMessage;
  }>): Promise<IdempotentDeliveryMutationResult>;

  markIdempotentDeliveryAmbiguous(input: Readonly<{
    idempotencyKey: string;
    payloadDigest: string;
    now: string;
  }>): Promise<IdempotentDeliveryMutationResult>;

  markIdempotentDeliveryFailed(input: Readonly<{
    idempotencyKey: string;
    payloadDigest: string;
    now: string;
    claimedAt?: string;
    failureCode: string;
  }>): Promise<IdempotentDeliveryMutationResult>;

  authorizeIdempotentDeliveryRetry(input: Readonly<{
    userId: string;
    idempotencyKey: string;
    payloadDigest: string;
    now: string;
  }>): Promise<IdempotentDeliveryMutationResult>;

  getIdempotentDeliveryState(input: Readonly<{
    userId: string;
    idempotencyKey: string;
  }>): Promise<Result<OutboundDeliveryState, WhatsAppError>>;
}
