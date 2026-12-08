import { createHash } from 'node:crypto';
import type { CalendarSchedule, WhatsAppScheduleClient } from './types.js';

export const INGRESS_RETRY_DELAYS_MS = [5 * 60_000, 20 * 60_000] as const;
export const INGRESS_RETRY_MIN_SPACING_MS = 10 * 60_000;
export const INGRESS_RETRY_WINDOW_MS = 50 * 60_000;
export const INGRESS_RETRY_LEASE_MS = 2 * 60_000;

export type LookaheadTrigger = Parameters<WhatsAppScheduleClient['sendOutboundMatrixMessage']>[0] & {
  idempotencyKey: string;
};

export function createLookaheadTrigger(input: {
  scheduleId: string;
  userId: string;
  localDate: string;
  scheduledFor: string;
  payload: CalendarSchedule['payload'];
}): LookaheadTrigger {
  return {
    userId: input.userId,
    target: input.payload.target,
    text: `${input.payload.prompt} Look ahead from the current time when processing this request, for the next 24 hours.`,
    notificationContext: {
      source: 'calendar',
      runId: `${input.scheduleId}_${input.localDate}`,
      phase: 'ack',
    },
    scheduledFor: input.scheduledFor,
    startNewSession: true,
    idempotencyKey: `calendar:${input.scheduleId}:${input.localDate}`,
  };
}

export function digestLookaheadTrigger(trigger: LookaheadTrigger): string {
  return createHash('sha256').update(JSON.stringify(trigger)).digest('hex');
}
