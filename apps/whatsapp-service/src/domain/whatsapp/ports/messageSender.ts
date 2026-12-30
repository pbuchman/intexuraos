/**
 * WhatsApp Message Sender Port.
 * Defines the interface for sending WhatsApp messages.
 */
import type { Result } from '@intexuraos/common-core';
import type { WhatsAppError } from './repositories.js';

/** Maximum time one WhatsApp provider request may remain in flight. */
export const WHATSAPP_MESSAGE_SEND_TIMEOUT_MS = 30_000;
export const WHATSAPP_TEXT_BODY_MAX_LENGTH = 4096;

/**
 * Result of sending a WhatsApp text message.
 */
export interface TextMessageSendResult {
  /** WhatsApp message ID (wamid) assigned by the API */
  wamid: string;
}

/**
 * WhatsApp interactive button for reply messages.
 */
export interface WhatsAppInteractiveButton {
  type: 'reply';
  reply: {
    id: string;
    title: string;
  };
}

export interface WhatsAppMessageDigestV1Template {
  kind?: 'message_digest_v1';
  digestName: string;
  digestExcerpt: string;
  runUrlSuffix: string;
}

export interface WhatsAppMessageDigestV2Template {
  kind: 'message_digest_v2';
  digestName: string;
  windowLabel: string;
  headline: string;
  digestBody: string;
  runUrlSuffix: string;
}

export type WhatsAppMessageDigestTemplate =
  | WhatsAppMessageDigestV1Template
  | WhatsAppMessageDigestV2Template;

/**
 * Port for sending WhatsApp messages.
 */
export interface WhatsAppMessageSender {
  /**
   * Send a text message reply to a user.
   * @param phoneNumber - User's phone number in E.164 format (e.g., +48123456789)
   * @param message - Text message to send
   * @returns The wamid of the sent message
   */
  sendTextMessage(
    phoneNumber: string,
    message: string
  ): Promise<Result<TextMessageSendResult, WhatsAppError>>;

  /**
   * Send an interactive message with buttons to a user.
   * @param phoneNumber - User's phone number in E.164 format (e.g., +48123456789)
   * @param message - Text message body
   * @param buttons - Interactive buttons to display
   * @returns The wamid of the sent message
   */
  sendInteractiveMessage(
    phoneNumber: string,
    message: string,
    buttons: WhatsAppInteractiveButton[]
  ): Promise<Result<TextMessageSendResult, WhatsAppError>>;

  /**
   * Send a CTA URL message that opens a link in the browser.
   * @param phoneNumber - User's phone number in E.164 format (e.g., +48123456789)
   * @param message - Text message body
   * @param ctaUrl - CTA URL button configuration
   * @returns The wamid of the sent message
   */
  sendCtaUrlMessage(
    phoneNumber: string,
    message: string,
    ctaUrl: { displayText: string; url: string }
  ): Promise<Result<TextMessageSendResult, WhatsAppError>>;

  /** Send the fixed approved Message Digest Utility template. */
  sendMessageDigestTemplate(
    phoneNumber: string,
    template: WhatsAppMessageDigestTemplate
  ): Promise<Result<TextMessageSendResult, WhatsAppError>>;
}
