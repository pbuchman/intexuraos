import type {
  IntexIncomingMessage,
  IntexIncomingMessageButtonResponse,
  IntexIncomingMessageReplyContext,
} from '../../domain/ports/incomingMessageHandler.js';
import {
  matrixCorpusSignedIngestV1Schema,
  notificationContextSchema,
  type MatrixCorpusSignedIngestV1,
} from '@intexuraos/http-contracts';

interface PubSubPushBody {
  message?: {
    data?: string;
    messageId?: string;
  };
}

export function decodeIntexMessageIngestPush(body: unknown): IntexIncomingMessage {
  const decoded = decodeIntexMessageIngestPushEnvelope(body);
  if (decoded.kind !== 'ordinary') throw new Error('Expected intex.message.ingest event');
  return decoded.message;
}

export type DecodedIntexMessageIngestPush =
  | Readonly<{ kind: 'ordinary'; message: IntexIncomingMessage }>
  | Readonly<{ kind: 'matrix_corpus'; envelope: MatrixCorpusSignedIngestV1 }>;

export function decodeIntexMessageIngestPushEnvelope(body: unknown): DecodedIntexMessageIngestPush {
  const data = extractData(body);
  const decoded = decodeJson(data);
  const matrix = matrixCorpusSignedIngestV1Schema.safeParse(decoded);
  if (matrix.success) return { kind: 'matrix_corpus', envelope: matrix.data };
  if (decoded === null || typeof decoded !== 'object') {
    throw new Error('Invalid intex.message.ingest event');
  }

  const event = decoded as Record<string, unknown>;
  if (event['kind'] === 'matrix_corpus_ingest') {
    throw new Error('Invalid Matrix corpus ingest event');
  }
  if (event['type'] !== 'intex.message.ingest') {
    throw new Error('Expected intex.message.ingest event');
  }

  return { kind: 'ordinary', message: toIntexIncomingMessage(event) };
}

function extractData(body: unknown): string {
  if (body === null || typeof body !== 'object') {
    throw new Error('Invalid Pub/Sub push body');
  }

  const pushBody = body as PubSubPushBody;
  if (typeof pushBody.message?.data !== 'string') {
    throw new Error('Invalid Pub/Sub push body');
  }

  return pushBody.message.data;
}

function decodeJson(data: string): unknown {
  try {
    return JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as unknown;
  } catch {
    throw new Error('Invalid Pub/Sub message JSON');
  }
}

function toIntexIncomingMessage(event: Record<string, unknown>): IntexIncomingMessage {
  const userId = requiredString(event, 'userId');
  const messageId = requiredString(event, 'messageId');
  const transcriptionJobId = optionalString(event, 'transcriptionJobId');
  const text = requiredStringAllowingEmpty(event, 'text');
  const sourceType = requiredString(event, 'sourceType');
  const sourceUrl = optionalString(event, 'sourceUrl');
  const timestamp = requiredString(event, 'timestamp');
  const whatsappSender = optionalString(event, 'whatsappSender');
  const replyContext = optionalReplyContext(event);
  const buttonResponse = optionalButtonResponse(event);

  return {
    type: 'intex.message.ingest',
    userId,
    messageId,
    ...(transcriptionJobId !== undefined ? { transcriptionJobId } : {}),
    text,
    sourceType,
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    timestamp,
    ...(whatsappSender !== undefined ? { whatsappSender } : {}),
    ...(replyContext !== undefined ? { replyContext } : {}),
    ...(buttonResponse !== undefined ? { buttonResponse } : {}),
    ...(event['notificationContext'] === undefined
      ? {}
      : { notificationContext: notificationContextSchema.parse(event['notificationContext']) }),
  };
}

function requiredString(event: Record<string, unknown>, key: string): string {
  const value = event[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid intex.message.ingest event: ${key} must be a string`);
  }
  return value;
}

function requiredStringAllowingEmpty(event: Record<string, unknown>, key: string): string {
  const value = event[key];
  if (typeof value !== 'string') {
    throw new Error(`Invalid intex.message.ingest event: ${key} must be a string`);
  }
  return value;
}

function optionalString(event: Record<string, unknown>, key: string): string | undefined {
  const value = event[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid intex.message.ingest event: ${key} must be a string`);
  }
  return value;
}

function optionalReplyContext(
  event: Record<string, unknown>
): IntexIncomingMessageReplyContext | undefined {
  const value = event['replyContext'];
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid intex.message.ingest event: replyContext must be an object');
  }

  const context = value as Record<string, unknown>;
  const replyToWamid = requiredString(context, 'replyToWamid');
  const source = requiredReplyContextSource(context['source']);
  const text = requiredString(context, 'text');
  const truncated = requiredBoolean(context, 'truncated');

  return {
    replyToWamid,
    source,
    text,
    truncated,
  };
}

function optionalButtonResponse(
  event: Record<string, unknown>
): IntexIncomingMessageButtonResponse | undefined {
  const value = event['buttonResponse'];
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid intex.message.ingest event: buttonResponse must be an object');
  }

  const button = value as Record<string, unknown>;
  return {
    buttonId: requiredString(button, 'buttonId'),
    buttonTitle: requiredString(button, 'buttonTitle'),
    replyToWamid: requiredString(button, 'replyToWamid'),
  };
}

function requiredReplyContextSource(value: unknown): IntexIncomingMessageReplyContext['source'] {
  if (value === 'inbound_user_message' || value === 'outbound_assistant_message') {
    return value;
  }
  throw new Error('Invalid intex.message.ingest event: replyContext.source is invalid');
}

function requiredBoolean(event: Record<string, unknown>, key: string): boolean {
  const value = event[key];
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid intex.message.ingest event: ${key} must be a boolean`);
  }
  return value;
}
