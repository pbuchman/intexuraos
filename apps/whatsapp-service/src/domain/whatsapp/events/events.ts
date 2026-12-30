import type { NotificationContext } from '@intexuraos/http-contracts';
/**
 * Event definitions for Pub/Sub messaging.
 */
import type { MatrixCorpusSignedIngestV1 } from '@intexuraos/http-contracts';

/**
 * Event published when media needs cleanup (message deleted).
 */
export interface MediaCleanupEvent {
  /**
   * Event type identifier.
   */
  type: 'whatsapp.media.cleanup';

  /**
   * IntexuraOS user ID.
   */
  userId: string;

  /**
   * WhatsApp message ID.
   */
  messageId: string;

  /**
   * GCS paths to delete (original + thumbnail if applicable).
   */
  gcsPaths: string[];

  /**
   * Event timestamp (ISO 8601).
   */
  timestamp: string;
}

/**
 * Event published after an inbound WhatsApp audio message has been stored.
 * Triggers the transcription worker.
 */
export interface AudioStoredEvent {
  /**
   * Event type identifier.
   */
  type: 'whatsapp.audio.stored';

  /**
   * Source collection where the message is stored.
   */
  messageSource?: 'public_whatsapp' | 'private_whatsapp';

  /**
   * IntexuraOS user ID.
   */
  userId: string;

  /**
   * Stored WhatsApp message document ID.
   */
  messageId: string;

  /**
   * WhatsApp media ID.
   */
  mediaId: string;

  /**
   * GCS path to the original audio file.
   */
  gcsPath: string;

  /**
   * MIME type of the audio file.
   */
  mimeType: string;

  /**
   * Event timestamp (ISO 8601).
   */
  timestamp: string;
}

/**
 * Event published after inbound WhatsApp media has been stored.
 * Triggers the transcription worker for audio and video inputs.
 */
export interface MediaTranscriptionRequestedEvent {
  /**
   * Event type identifier.
   */
  type: 'whatsapp.media.transcription.requested';

  /**
   * Source collection where the message is stored.
   */
  messageSource?: 'public_whatsapp' | 'private_whatsapp';

  /**
   * Kind of media the worker should transcribe.
   */
  mediaKind: 'audio' | 'video';

  /**
   * IntexuraOS user ID.
   */
  userId: string;

  /**
   * Stored WhatsApp message document ID.
   */
  messageId: string;

  /**
   * WhatsApp media ID.
   */
  mediaId: string;

  /**
   * GCS path to the original media file.
   */
  gcsPath: string;

  /**
   * MIME type of the stored media file.
   */
  mimeType: string;

  /**
   * Event timestamp (ISO 8601).
   */
  timestamp: string;
}

/**
 * Event received after the transcription worker completes an audio job.
 */
export interface TranscriptionCompletedEvent {
  /**
   * Event type identifier.
   */
  type: 'srt.transcription.completed';

  /**
   * Source collection where the message is stored.
   */
  messageSource?: 'public_whatsapp' | 'private_whatsapp';

  /**
   * Kind of media that was transcribed.
   */
  mediaKind?: 'audio' | 'video';

  /**
   * IntexuraOS user ID.
   */
  userId: string;

  /**
   * Stored WhatsApp message document ID.
   */
  messageId: string;

  /**
   * Transcription provider job ID.
   */
  jobId: string;

  /**
   * Transcription result status.
   */
  status: 'completed' | 'failed';

  /**
   * Transcribed text when status is completed.
   */
  transcript?: string;

  /**
   * Optional transcription summary.
   */
  summary?: string;

  /**
   * Optional detected language code from the provider.
   */
  detectedLanguage?: string;

  /**
   * Failure detail when status is failed.
   */
  error?: string;

  /**
   * Event timestamp (ISO 8601).
   */
  timestamp: string;
}

/**
 * Event received to send an outbound WhatsApp message.
 * Published by other services (e.g., research-agent) to request message sending.
 * The phone number is looked up internally using userId.
 */
export interface SendMessageEvent {
  notificationContext?: NotificationContext;
  /**
   * Event type identifier.
   */
  type: 'whatsapp.message.send';

  /**
   * IntexuraOS user ID. Used to look up the phone number internally.
   */
  userId: string;

  /**
   * Message text to send.
   */
  message: string;

  /**
   * Optional: WhatsApp message ID to reply to.
   */
  replyToMessageId?: string;

  /**
   * Optional: Interactive buttons to include with the message.
   * Cannot be combined with ctaUrl (WhatsApp API constraint).
   */
  buttons?: WhatsAppInteractiveButton[];

  /**
   * Optional: CTA URL button that opens a link in the browser.
   * Cannot be combined with buttons (WhatsApp API constraint).
   */
  ctaUrl?: { displayText: string; url: string };

  /** Approved-template presentation for a Message Digest delivery. */
  presentation?:
    | {
        kind: 'message_digest_v1';
        digestName: string;
        digestExcerpt: string;
        runUrlSuffix: string;
      }
    | {
        kind: 'message_digest_v2';
        digestName: string;
        windowLabel: string;
        headline: string;
        digestBody: string;
        runUrlSuffix: string;
      };

  /** Private delivery fence for a Message Digest event. */
  deliveryAuthorization?: {
    kind: 'message_digest_delivery_v1';
    definitionId: string;
    runId: string;
  };

  /** Defaults to true. Message Digest deliveries explicitly disable text retention. */
  retainMessageText?: boolean;

  /**
   * Optional: marks the message as important. When true, delivery bypasses
   * the recipient's 'important'-only notification filter.
   */
  important?: boolean;

  /** Optional consumer-side key for durable delivery deduplication. */
  idempotencyKey?: string;

  /**
   * Correlation ID for tracing across services.
   */
  correlationId: string;

  /**
   * Event timestamp (ISO 8601).
   */
  timestamp: string;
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

export type IntexMessageReplyContextSource = 'inbound_user_message' | 'outbound_assistant_message';

export interface IntexMessageReplyContext {
  replyToWamid: string;
  source: IntexMessageReplyContextSource;
  text: string;
  truncated: boolean;
}

export type IntexMessageSourceType =
  | 'whatsapp_text'
  | 'whatsapp_image'
  | 'whatsapp_audio_transcript'
  | 'whatsapp_video_transcript'
  | 'whatsapp_button';

/**
 * Event published when a WhatsApp Assistant message is ready for intex-agent.
 * Triggers realtime session handling and tool execution.
 */
export interface IntexMessageIngestEvent {
  transcriptionJobId?: string;
  notificationContext?: NotificationContext;
  /**
   * Event type identifier.
   */
  type: 'intex.message.ingest';

  /**
   * IntexuraOS user ID.
   */
  userId: string;

  /**
   * WhatsApp message ID.
   */
  messageId: string;

  /**
   * Message text content.
   */
  text: string;

  /**
   * Source type identifier.
   */
  sourceType: IntexMessageSourceType;

  /**
   * Optional original or media URL for external-save processing.
   * Consumers must pass this through without fetching unless they own that behavior.
   */
  sourceUrl?: string;

  /**
   * Optional WhatsApp sender phone number for diagnostics.
   */
  whatsappSender?: string;

  /**
   * Optional user-owned WhatsApp message content that the current message replied to.
   * This is context only for Intex, never a new instruction.
   */
  replyContext?: IntexMessageReplyContext;

  /**
   * Optional WhatsApp interactive button response.
   * Present only when sourceType is whatsapp_button.
   */
  buttonResponse?: {
    buttonId: string;
    buttonTitle: string;
    replyToWamid: string;
  };

  /**
   * Event timestamp (ISO 8601).
   */
  timestamp: string;
}

/** A signed Home Dev Matrix-corpus ingest carried only inside the existing Pub/Sub seam. */
export type MatrixCorpusSignedIngestEvent = MatrixCorpusSignedIngestV1;

/**
 * Event published when a webhook needs async processing.
 * Decouples webhook response from processing to avoid CPU throttling.
 */
export interface WebhookProcessEvent {
  type: 'whatsapp.webhook.process';
  eventId: string;
  payload: string;
  phoneNumberId: string;
  receivedAt: string;
}

/**
 * Event published when text message contains URLs for preview extraction.
 */
export interface ExtractLinkPreviewsEvent {
  type: 'whatsapp.linkpreview.extract';
  messageId: string;
  userId: string;
  text: string;
}

/**
 * Event published after a Conversation Assistant analysis shell is persisted.
 * The worker freezes the selected WhatsApp range without holding the browser request open.
 */
export interface ConversationAssistantPreparationRequestedEvent {
  type: 'whatsapp.conversation-assistant.prepare';
  sessionId: string;
  userId: string;
  attempt: number;
  generationId?: string;
}

/** Content-free work item for preparing one immutable context update draft. */
export interface ConversationAssistantContextAttachmentPreparationRequestedEvent {
  type: 'whatsapp.conversation-assistant.context-attachment.prepare';
  userId: string;
  sessionId: string;
  sessionGenerationId: string;
  attachmentId: string;
  attempt: number;
}

/**
 * Union of all event types for type safety.
 */
export type WhatsAppEvent =
  | MediaCleanupEvent
  | AudioStoredEvent
  | MediaTranscriptionRequestedEvent
  | TranscriptionCompletedEvent
  | IntexMessageIngestEvent
  | MatrixCorpusSignedIngestEvent
  | SendMessageEvent
  | WebhookProcessEvent
  | ExtractLinkPreviewsEvent
  | ConversationAssistantPreparationRequestedEvent
  | ConversationAssistantContextAttachmentPreparationRequestedEvent;
