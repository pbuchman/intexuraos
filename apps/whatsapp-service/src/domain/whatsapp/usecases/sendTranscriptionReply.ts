import { createHash } from 'node:crypto';
import { err, type Logger } from '@intexuraos/common-core';
import type { TranscriptionCompletedEvent } from '../events/index.js';
import type { EventPublisherPort } from '../ports/eventPublisher.js';
import type { WhatsAppMessageRepository } from '../ports/repositories.js';
import type { WhatsAppMessage } from '../models/WhatsAppMessage.js';
import { WHATSAPP_TEXT_BODY_MAX_LENGTH } from '../ports/messageSender.js';
import type {
  IdempotentDeliveryReserveResult,
  OutboundMessageRepository,
} from '../ports/outboundMessageRepository.js';
import type { SendMessageError, WhatsAppCloudApiPort } from '../ports/whatsappCloudApi.js';
import { TRANSCRIPTION_PREPARATION_FAILED } from '../utils/outboundDeliveryRetry.js';

const TRANSCRIPTION_FAILURE_REPLY =
  'I could not transcribe this voice message. Please try again or send text.';
const CORRELATION_TTL_SECONDS = 7 * 24 * 60 * 60;

function splitReply(text: string): string[] {
  if (text.length <= WHATSAPP_TEXT_BODY_MAX_LENGTH) return [text];
  const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text);
  const parts: string[] = [];
  let start = 0;
  while (text.length - start > WHATSAPP_TEXT_BODY_MAX_LENGTH) {
    let end = start + WHATSAPP_TEXT_BODY_MAX_LENGTH;
    // The strict loop bound guarantees that end is a valid UTF-16 index in text.
    const { index: boundary } = graphemes.containing(end) as Intl.SegmentData;
    if (boundary > start) {
      end = boundary;
    } else {
      // Even a single oversized grapheme must make progress without splitting a surrogate pair.
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}

interface TranscriptionReplyInput {
  message: WhatsAppMessage;
  event: TranscriptionCompletedEvent;
  transcript: string | undefined;
  startBefore: number;
  messageRepository: WhatsAppMessageRepository;
  eventPublisher: EventPublisherPort;
  whatsappCloudApi: WhatsAppCloudApiPort;
  outboundMessageRepository: OutboundMessageRepository;
  logger: Logger;
}

type Preparation = 'handled' | 'update_failed' | 'ingest_failed';
type Delivery = Preparation | 'duplicate' | 'retry';

function digest(values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function persistenceFailure(): { ok: false; code: 'PERSISTENCE_ERROR' } {
  return { ok: false, code: 'PERSISTENCE_ERROR' };
}

async function prepare(input: TranscriptionReplyInput): Promise<Preparation> {
  const { event, message, transcript, messageRepository, eventPublisher, logger } = input;
  let step: 'update_failed' | 'ingest_failed' = 'update_failed';
  try {
    const updated = await messageRepository.updateTranscription(
      event.userId,
      event.messageId,
      transcript === undefined
        ? {
            status: 'failed',
            jobId: event.jobId,
            error: {
              code: 'TRANSCRIPTION_FAILED',
              message: event.error ?? 'Transcription failed',
            },
            completedAt: event.timestamp,
          }
        : {
            status: 'completed',
            jobId: event.jobId,
            text: transcript,
            ...(event.summary !== undefined ? { summary: event.summary } : {}),
            completedAt: event.timestamp,
          }
    );
    if (!updated.ok) {
      logger.error({ code: updated.error.code }, 'Failed to update audio message transcription');
      return 'update_failed';
    }
    if (transcript !== undefined) {
      step = 'ingest_failed';
      const video = (event.mediaKind ?? message.mediaType) === 'video';
      const published = await eventPublisher.publishIntexMessageIngest({
        type: 'intex.message.ingest',
        userId: event.userId,
        messageId: message.waMessageId,
        transcriptionJobId: event.jobId,
        sourceType: video ? 'whatsapp_video_transcript' : 'whatsapp_audio_transcript',
        text: transcript,
        whatsappSender: message.fromNumber,
        timestamp: event.timestamp,
      });
      if (!published.ok) {
        logger.error(
          { code: published.error.code },
          'Failed to publish completed audio transcript to Intex'
        );
        return 'ingest_failed';
      }
    }
    return 'handled';
  } catch {
    logger.error({ step }, 'Unexpected error preparing transcription reply');
    return step;
  }
}

async function reservePart(
  receipts: OutboundMessageRepository,
  claim: {
    idempotencyKey: string;
    payloadDigest: string;
    userId: string;
    now: string;
    expiresAt: number;
    prepareBeforeSend: boolean;
  }
): Promise<IdempotentDeliveryReserveResult> {
  const reserved = await receipts.reserveIdempotentDelivery(claim).catch(persistenceFailure);
  if (!reserved.ok || reserved.disposition !== 'duplicate_failed') return reserved;

  // Reopen only a persisted pre-send failure on redelivery. A lost authorization acknowledgement
  // leaves either the same failed record or retry_ready, both recoverable on the next push.
  const prior = await receipts.getIdempotentDeliveryState(claim).catch(() => undefined);
  if (prior?.ok !== true) return persistenceFailure();
  if (
    prior.value.status !== 'failed' ||
    prior.value.failureCode !== TRANSCRIPTION_PREPARATION_FAILED
  )
    return reserved;
  const authorized = await receipts
    .authorizeIdempotentDeliveryRetry(claim)
    .catch(persistenceFailure);
  if (!authorized.ok) return persistenceFailure();
  return await receipts.reserveIdempotentDelivery(claim).catch(persistenceFailure);
}

export async function sendTranscriptionReply(input: TranscriptionReplyInput): Promise<Delivery> {
  const {
    message,
    event,
    transcript,
    whatsappCloudApi,
    outboundMessageRepository: receipts,
    logger,
  } = input;
  const phoneNumberId = message.metadata?.phoneNumberId;
  if (phoneNumberId === undefined || phoneNumberId.trim() === '') {
    logger.info({}, 'Skipping transcription reply because phoneNumberId metadata is missing');
    return await prepare(input);
  }

  const text =
    transcript === undefined ? TRANSCRIPTION_FAILURE_REPLY : `Transcription:\n${transcript}`;
  const parts = splitReply(text);
  // Bind even part one to the whole job. A changed tail must never complete an older prefix.
  const job = digest([message.userId, event.messageId, event.jobId]);
  const payload = digest([
    phoneNumberId,
    message.fromNumber,
    message.waMessageId,
    event.mediaKind ?? message.mediaType,
    parts,
  ]);
  let handled = false;
  for (const [index, part] of parts.entries()) {
    if (Date.now() >= input.startBefore) return 'retry';
    const key = {
      idempotencyKey: `transcription:${job}:${String(index)}`,
      payloadDigest: digest([job, payload, index]),
    };
    const now = new Date();
    const expiresAt = Math.floor(now.getTime() / 1000) + CORRELATION_TTL_SECONDS;
    const reservation = await reservePart(receipts, {
      ...key,
      userId: message.userId,
      now: now.toISOString(),
      prepareBeforeSend: true,
      expiresAt,
    });
    if (!reservation.ok) {
      logger.error({ code: reservation.code }, 'Failed to reserve transcription reply');
      return reservation.code === 'PERSISTENCE_ERROR' ? 'retry' : 'duplicate';
    }
    if (reservation.disposition === 'duplicate_sent') continue;
    if (reservation.disposition === 'duplicate_in_flight') return 'retry';
    if (reservation.disposition !== 'acquired') return 'duplicate';

    // Only the owner of the first part stores and forwards the transcript.
    if (index === 0) {
      const prepared = await prepare(input);
      if (prepared !== 'handled') {
        const failed = await receipts
          .markIdempotentDeliveryFailed({
            ...key,
            now: new Date().toISOString(),
            claimedAt: now.toISOString(),
            failureCode: TRANSCRIPTION_PREPARATION_FAILED,
          })
          .catch(persistenceFailure);
        if (!failed.ok) {
          logger.error({ code: failed.code }, 'Failed to record transcription preparation failure');
        }
        return prepared;
      }
    }

    // Only the current preparation lease may cross the irreversible POST boundary.
    const sending = await receipts
      .startPreparedDelivery({
        ...key,
        userId: message.userId,
        claimedAt: now.toISOString(),
        now: new Date().toISOString(),
      })
      .catch(persistenceFailure);
    if (!sending.ok) return 'retry';

    const started = performance.now();
    const result = await whatsappCloudApi
      .sendMessage(phoneNumberId, message.fromNumber, part, message.waMessageId)
      .catch(() =>
        err<SendMessageError>({
          code: 'INTERNAL_ERROR',
          message: 'Unexpected WhatsApp send failure',
          transportFailure: 'transport_error',
        })
      );
    const completedAt = new Date().toISOString();
    if (!result.ok) {
      const { httpStatus, providerCode, transportFailure } = result.error;
      const rejected = httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500;
      const outcome =
        transportFailure ??
        (httpStatus === undefined ? 'unknown' : httpStatus < 300 ? 'invalid_ack' : 'http_error');
      const durationMs = Math.round(performance.now() - started);
      const marked = await (
        rejected
          ? receipts.markIdempotentDeliveryFailed({
              ...key,
              now: completedAt,
              failureCode: 'PROVIDER_REJECTED',
            })
          : receipts.markIdempotentDeliveryAmbiguous({ ...key, now: completedAt })
      ).catch(persistenceFailure);
      logger.error(
        {
          _sentryTags: {
            'whatsapp.operation': 'send_transcription_reply',
            'whatsapp.disposition': rejected ? 'rejected' : 'ambiguous',
            'whatsapp.part': String(index + 1),
            'whatsapp.part_count': String(parts.length),
            'whatsapp.part_length': String(part.length),
            'whatsapp.message_length': String(text.length),
            'whatsapp.attempt_count': '1',
            'whatsapp.attempt_1': `${outcome};duration_ms=${String(durationMs)}`,
            ...(marked.ok ? {} : { 'whatsapp.receipt_error': marked.code }),
            ...(httpStatus === undefined ? {} : { 'whatsapp.http_status': String(httpStatus) }),
            ...(providerCode === undefined
              ? {}
              : { 'whatsapp.provider_code': String(providerCode) }),
          },
        },
        'Failed to send transcription reply'
      );
      return 'handled';
    }

    const completion = {
      ...key,
      outboundMessage: {
        wamid: result.value.messageId,
        correlationId: `transcription:${event.messageId}:${event.jobId}`,
        userId: message.userId,
        messageText: part,
        sentAt: completedAt,
        expiresAt,
      },
    };
    // Only the transaction may be retried after a lost acknowledgement, never the POST.
    let saved = await receipts.completeIdempotentDelivery(completion).catch(persistenceFailure);
    if (!saved.ok && saved.code === 'PERSISTENCE_ERROR') {
      saved = await receipts.completeIdempotentDelivery(completion).catch(persistenceFailure);
    }
    if (!saved.ok) {
      const marked = await receipts
        .markIdempotentDeliveryAmbiguous({ ...key, now: completedAt })
        .catch(persistenceFailure);
      logger.error(
        { code: saved.code, part: index + 1, partCount: parts.length, ambiguous: marked.ok },
        'Failed to persist transcription reply acceptance'
      );
      return 'handled';
    }
    handled = true;
  }
  return handled ? 'handled' : 'duplicate';
}
