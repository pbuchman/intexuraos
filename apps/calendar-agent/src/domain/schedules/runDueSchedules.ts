import { ok, type Logger, type Result } from '@intexuraos/common-core';
import type { NotificationRunState } from '@intexuraos/http-contracts';
import type { CalendarError } from '../errors.js';
import { createLookaheadTrigger, digestLookaheadTrigger } from './lookaheadTrigger.js';
import type { CalendarScheduleRepository } from './scheduleRepository.js';
import type { CalendarScheduleRun, WhatsAppScheduleClient } from './types.js';
import { calculateNextDailyRunAfterLocalDate } from './scheduleTime.js';

const RETRY_INTERVAL_MS = 15 * 60 * 1000;

export interface RunDueSchedulesRequest {
  now: string;
  batchSize: number;
  leaseOwnerId: string;
}

export interface RunDueSchedulesDeps {
  scheduleRepository: CalendarScheduleRepository;
  whatsAppScheduleClient: WhatsAppScheduleClient;
  logger: Logger;
  now?: () => string;
}

function isAwaitingIngress(state: NotificationRunState): boolean {
  return state.status === 'pending' && state.stage === 'awaiting_ingress';
}

async function reconcilePendingRuns(
  request: RunDueSchedulesRequest,
  deps: RunDueSchedulesDeps
): Promise<Result<void, CalendarError>> {
  const repository = deps.scheduleRepository;
  const client = deps.whatsAppScheduleClient;
  if (
    repository.listPendingRuns === undefined ||
    repository.markRunDelivery === undefined ||
    client.getNotificationRunState === undefined
  ) {
    return ok(undefined);
  }
  const pending = await repository.listPendingRuns(request.now);
  if (!pending.ok) return pending;

  const now = deps.now ?? ((): string => request.now);
  for (const run of pending.value) {
    const query = { userId: run.userId, source: 'calendar', runId: run.id };
    let receipt = await client.getNotificationRunState(query);
    if (!receipt.ok) {
      return { ok: false, error: notificationObservationError };
    }

    if (
      run.status === 'sent' &&
      run.deliveryStatus === 'pending' &&
      run.stage === 'awaiting_ingress' &&
      isAwaitingIngress(receipt.value) &&
      repository.claimIngressRetry !== undefined &&
      repository.finishIngressRetry !== undefined
    ) {
      const claimed = await repository.claimIngressRetry({
        runId: run.id,
        scheduleId: run.scheduleId,
        now: now(),
      });
      if (!claimed.ok) return claimed;
      if (claimed.value !== null) {
        const { trigger, attempt, token, expiresAt } = claimed.value;
        receipt = await client.getNotificationRunState(query);
        if (!receipt.ok) return { ok: false, error: notificationObservationError };
        if (isAwaitingIngress(receipt.value) && now() < expiresAt) {
          const outbound = await client.sendOutboundMatrixMessage({
            ...trigger,
            idempotencyKey: `${trigger.idempotencyKey}:ingress-retry:${String(attempt)}`,
          });
          if (!outbound.ok || outbound.value.status !== 'sent') {
            deps.logger.warn({ attempt }, 'Calendar ingress retry was not accepted');
          }
          const finished = await repository.finishIngressRetry({ runId: run.id, token });
          if (!finished.ok) return finished;
        }
      }
    }

    const delivery = observeDelivery(run, receipt.value, now());
    if (delivery !== null) {
      const recorded = await repository.markRunDelivery({ run, ...delivery });
      if (!recorded.ok) return recorded;
    }
  }
  return ok(undefined);
}

const notificationObservationError: CalendarError = {
  code: 'INTERNAL_ERROR',
  message: 'Failed to observe notification delivery',
};

function observeDelivery(
  run: CalendarScheduleRun,
  receipt: NotificationRunState,
  now: string
): Omit<Parameters<NonNullable<CalendarScheduleRepository['markRunDelivery']>>[0], 'run'> | null {
  const expired =
    receipt.status === 'pending' && Date.parse(now) - Date.parse(run.startedAt) >= 6 * 3600000;
  const status = expired ? 'failed' : receipt.status;
  const stage = expired ? 'failed' : receipt.stage;
  if (status === run.deliveryStatus && stage === run.stage) return null;

  const failureCode = expired ? 'DELIVERY_EXPIRED' : receipt.failureCode;
  return {
    status,
    ...(stage === undefined ? {} : { stage }),
    at: receipt.deliveredAt ?? now,
    ...(failureCode === undefined ? {} : { failureCode }),
  };
}

export async function runDueSchedules(
  request: RunDueSchedulesRequest,
  deps: RunDueSchedulesDeps
): Promise<Result<{ claimed: number; sent: number; failed: number }, CalendarError>> {
  const reconciled = await reconcilePendingRuns(request, deps);
  if (!reconciled.ok) return reconciled;
  const claimResult = await deps.scheduleRepository.claimDueSchedules({
    now: request.now,
    limit: request.batchSize,
    leaseOwnerId: request.leaseOwnerId,
    leaseDurationMs: RETRY_INTERVAL_MS,
  });
  if (!claimResult.ok) {
    return claimResult;
  }

  let sent = 0;
  let failed = 0;

  for (const claimed of claimResult.value) {
    const trigger = createLookaheadTrigger({
      scheduleId: claimed.schedule.id,
      userId: claimed.schedule.userId,
      localDate: claimed.localDate,
      scheduledFor: claimed.scheduledFor,
      payload: claimed.schedule.payload,
    });
    const sendResult = await deps.whatsAppScheduleClient.sendOutboundMatrixMessage(trigger);

    const nextDailyRunAt = calculateNextDailyRunAfterLocalDate(
      claimed.localDate,
      claimed.schedule.cadence.localTime,
      claimed.schedule.cadence.timeZone
    );

    if (!sendResult.ok) {
      failed += 1;
      const retryAt = new Date(new Date(request.now).getTime() + RETRY_INTERVAL_MS).toISOString();
      const markFailed = await deps.scheduleRepository.markRunFailed({
        scheduleId: claimed.schedule.id,
        userId: claimed.schedule.userId,
        taskType: claimed.schedule.taskType,
        localDate: claimed.localDate,
        scheduledFor: claimed.scheduledFor,
        startedAt: claimed.startedAt,
        finishedAt: request.now,
        error: sendResult.error.message,
        retryable: true,
        nextRunAt: retryAt,
      });
      if (!markFailed.ok) {
        return markFailed;
      }
      continue;
    }

    if (sendResult.value.status === 'setup_required') {
      failed += 1;
      const markFailed = await deps.scheduleRepository.markRunFailed({
        scheduleId: claimed.schedule.id,
        userId: claimed.schedule.userId,
        taskType: claimed.schedule.taskType,
        localDate: claimed.localDate,
        scheduledFor: claimed.scheduledFor,
        startedAt: claimed.startedAt,
        finishedAt: request.now,
        error: sendResult.value.reason,
        retryable: false,
        nextRunAt: nextDailyRunAt,
      });
      if (!markFailed.ok) {
        return markFailed;
      }
      continue;
    }

    if (sendResult.value.status === 'error') {
      failed += 1;
      const retryAt = new Date(new Date(request.now).getTime() + RETRY_INTERVAL_MS).toISOString();
      const markFailed = await deps.scheduleRepository.markRunFailed({
        scheduleId: claimed.schedule.id,
        userId: claimed.schedule.userId,
        taskType: claimed.schedule.taskType,
        localDate: claimed.localDate,
        scheduledFor: claimed.scheduledFor,
        startedAt: claimed.startedAt,
        finishedAt: request.now,
        error: sendResult.value.message,
        retryable: true,
        nextRunAt: retryAt,
      });
      if (!markFailed.ok) {
        return markFailed;
      }
      continue;
    }

    const markSent = await deps.scheduleRepository.markRunSent({
      scheduleId: claimed.schedule.id,
      userId: claimed.schedule.userId,
      taskType: claimed.schedule.taskType,
      localDate: claimed.localDate,
      scheduledFor: claimed.scheduledFor,
      startedAt: claimed.startedAt,
      finishedAt: deps.now?.() ?? request.now,
      triggerDigest: digestLookaheadTrigger(trigger),
      matrixEventId: sendResult.value.matrixEventId,
      nextRunAt: nextDailyRunAt,
    });
    if (!markSent.ok) {
      return markSent;
    }
    sent += 1;
  }

  return ok({
    claimed: claimResult.value.length,
    sent,
    failed,
  });
}
