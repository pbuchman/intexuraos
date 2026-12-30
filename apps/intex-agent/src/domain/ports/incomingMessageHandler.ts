import type { NotificationContext } from '@intexuraos/http-contracts';
export type IntexIncomingMessageReplyContextSource =
  | 'inbound_user_message'
  | 'outbound_assistant_message';

export interface IntexIncomingMessageReplyContext {
  replyToWamid: string;
  source: IntexIncomingMessageReplyContextSource;
  text: string;
  truncated: boolean;
}

export interface IntexIncomingMessageButtonResponse {
  buttonId: string;
  buttonTitle: string;
  replyToWamid: string;
}

export interface IntexIncomingMessage {
  transcriptionJobId?: string;
  notificationContext?: NotificationContext;
  type: 'intex.message.ingest';
  userId: string;
  messageId: string;
  text: string;
  sourceType: string;
  sourceUrl?: string;
  whatsappSender?: string;
  replyContext?: IntexIncomingMessageReplyContext;
  buttonResponse?: IntexIncomingMessageButtonResponse;
  timestamp: string;
}

export interface IncomingMessageHandlerResult {
  sessionId: string;
}

export interface IncomingMessageHandler {
  handle(input: IntexIncomingMessage): Promise<IncomingMessageHandlerResult>;
}

/** Only raised before any session changes, replies or tool executions. */
export class InitialSessionReadError extends Error {}
