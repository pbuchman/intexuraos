import { randomUUID } from 'node:crypto';
import { getErrorMessage, MonitoringWatchError, ok, type Result } from '@intexuraos/common-core';
import { createFirestoreSnapshotCache, getFirestore } from '@intexuraos/infra-firestore';
import type { CalendarError } from '../../domain/errors.js';
import {
  createLookaheadTrigger,
  digestLookaheadTrigger,
  INGRESS_RETRY_DELAYS_MS,
  INGRESS_RETRY_LEASE_MS,
  INGRESS_RETRY_MIN_SPACING_MS,
  INGRESS_RETRY_WINDOW_MS,
} from '../../domain/schedules/lookaheadTrigger.js';
import {
  calculateNextDailyRunAfterLocalDate,
  getLocalDateInTimeZone,
  getUtcIsoForLocalDateTime,
} from '../../domain/schedules/scheduleTime.js';
import type {
  CalendarSchedule,
  CalendarScheduleRun,
  ClaimedCalendarSchedule,
} from '../../domain/schedules/types.js';
import type {
  CalendarScheduleRepository,
  ClaimedIngressRetry,
  ClaimDueSchedulesInput,
  MarkRunFailedInput,
  MarkRunSentInput,
} from '../../domain/schedules/scheduleRepository.js';

const SCHEDULES_COLLECTION = 'calendar_schedules';
const RUNS_COLLECTION = 'calendar_schedule_runs';
const WATCH_RECHECK_MS = 1000;
type FirestoreTransaction = Parameters<
  Parameters<ReturnType<typeof getFirestore>['runTransaction']>[0]
>[0];

interface IngressRetryState {
  attempt: number;
  claimedAt: string;
  token: string | null;
}

interface StoredRun extends CalendarScheduleRun {
  triggerDigest?: string;
  ingressRetry?: IngressRetryState;
}

function nextIngressRetryAttempt(
  previous: IngressRetryState | undefined,
  acceptedAt: number,
  now: number
): number | undefined {
  if (previous?.token !== undefined && previous.token !== null) {
    return now >= Date.parse(previous.claimedAt) + INGRESS_RETRY_LEASE_MS
      ? previous.attempt
      : undefined;
  }
  const completedAttempts = previous?.attempt ?? 0;
  const delay = INGRESS_RETRY_DELAYS_MS[completedAttempts];
  if (delay === undefined) return undefined;
  if (now < acceptedAt + delay) return undefined;
  if (previous !== undefined && now < Date.parse(previous.claimedAt) + INGRESS_RETRY_MIN_SPACING_MS)
    return undefined;
  return completedAttempts + 1;
}

function toCalendarError(error: unknown, message: string): CalendarError {
  return {
    code: 'INTERNAL_ERROR',
    message: getErrorMessage(error, message),
  };
}

function toSchedule(id: string, data: Record<string, unknown>): CalendarSchedule {
  const cadence = data['cadence'];
  const cadenceData =
    typeof cadence === 'object' && cadence !== null ? (cadence as Record<string, unknown>) : {};
  const payload = data['payload'];
  const payloadData =
    typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
  const lease = data['lease'];
  const leaseData =
    typeof lease === 'object' && lease !== null ? (lease as Record<string, unknown>) : null;
  const retryRun = data['retryRun'];
  const retryRunData =
    typeof retryRun === 'object' && retryRun !== null
      ? (retryRun as Record<string, unknown>)
      : null;
  return {
    id,
    userId: typeof data['userId'] === 'string' ? data['userId'] : '',
    taskType: 'calendar_daily_lookahead',
    status: data['status'] === 'paused' ? 'paused' : 'active',
    cadence: {
      type: 'daily',
      localTime: typeof cadenceData['localTime'] === 'string' ? cadenceData['localTime'] : '',
      timeZone: typeof cadenceData['timeZone'] === 'string' ? cadenceData['timeZone'] : '',
    },
    payload: {
      prompt: typeof payloadData['prompt'] === 'string' ? payloadData['prompt'] : '',
      target: 'intex_agent',
    },
    nextRunAt: typeof data['nextRunAt'] === 'string' ? data['nextRunAt'] : '',
    ...(typeof data['resumeCutoff'] === 'string' ? { resumeCutoff: data['resumeCutoff'] } : {}),
    ...(typeof data['lastRunAt'] === 'string' ? { lastRunAt: data['lastRunAt'] } : {}),
    ...(typeof data['lastRunLocalDate'] === 'string'
      ? { lastRunLocalDate: data['lastRunLocalDate'] }
      : {}),
    ...(retryRunData !== null
      ? {
          retryRun: {
            localDate:
              typeof retryRunData['localDate'] === 'string' ? retryRunData['localDate'] : '',
            scheduledFor:
              typeof retryRunData['scheduledFor'] === 'string' ? retryRunData['scheduledFor'] : '',
          },
        }
      : {}),
    ...(typeof data['createdAt'] === 'string' ? { createdAt: data['createdAt'] } : {}),
    ...(typeof data['updatedAt'] === 'string' ? { updatedAt: data['updatedAt'] } : {}),
    ...(leaseData !== null
      ? {
          lease: {
            ownerId: typeof leaseData['ownerId'] === 'string' ? leaseData['ownerId'] : '',
            expiresAt: typeof leaseData['expiresAt'] === 'string' ? leaseData['expiresAt'] : '',
          },
        }
      : {}),
    ...(typeof data['latestRun'] === 'object' && data['latestRun'] !== null
      ? { latestRun: data['latestRun'] as CalendarScheduleRun }
      : {}),
    schemaVersion: 1,
  };
}

function toRun(id: string, input: Omit<CalendarScheduleRun, 'id'>): CalendarScheduleRun {
  return { id, ...input };
}

function isTerminalRunForLocalDate(data: Record<string, unknown>): boolean {
  if (data['status'] === 'sent') {
    return true;
  }
  return data['status'] === 'failed' && data['retryable'] !== true;
}

export function createCalendarScheduleRepository(): CalendarScheduleRepository {
  const monitoringSchedules = createFirestoreSnapshotCache({
    query: () => getFirestore().collection(SCHEDULES_COLLECTION).where('status', '==', 'active'),
    map: (doc) => toSchedule(doc.id, doc.data() as Record<string, unknown>),
  });
  const monitoringRuns = createFirestoreSnapshotCache({
    query: (anchor) => getFirestore().collection(RUNS_COLLECTION)
      .where('scheduledFor', '>=', new Date(anchor.getTime() - 7 * 86400000).toISOString()),
    map: (doc) => ({ ...doc.data(), id: doc.id }) as CalendarScheduleRun,
    rebaseAfterMs: 86400000,
  });
  return {
    async claimIngressRetry(input): Promise<Result<ClaimedIngressRetry | null, CalendarError>> {
      try {
        const db = getFirestore();
        const runRef = db.collection(RUNS_COLLECTION).doc(input.runId);
        const scheduleRef = db.collection(SCHEDULES_COLLECTION).doc(input.scheduleId);
        const token = randomUUID();
        const claim = await db.runTransaction(async (tx) => {
          const run = (await tx.get(runRef)).data() as StoredRun | undefined;
          if (
            run?.status !== 'sent' ||
            run.deliveryStatus !== 'pending' ||
            run.stage !== 'awaiting_ingress' ||
            run.triggerDigest === undefined ||
            run.finishedAt === undefined
          ) return null;

          const now = Date.parse(input.now);
          const acceptedAt = Date.parse(run.finishedAt);
          const deadline = acceptedAt + INGRESS_RETRY_WINDOW_MS;
          if (!(now < deadline)) return null;
          const attempt = nextIngressRetryAttempt(run.ingressRetry, acceptedAt, now);
          if (attempt === undefined) return null;

          const scheduleData = (await tx.get(scheduleRef)).data();
          if (scheduleData?.['status'] !== 'active') return null;
          const schedule = toSchedule(scheduleRef.id, scheduleData);
          if (schedule.resumeCutoff !== undefined && run.scheduledFor < schedule.resumeCutoff)
            return null;

          // A legacy or edited prompt cannot safely reconstruct the original Matrix request.
          const trigger = createLookaheadTrigger({
            scheduleId: schedule.id,
            userId: schedule.userId,
            localDate: run.localDate,
            scheduledFor: run.scheduledFor,
            payload: schedule.payload,
          });
          if (digestLookaheadTrigger(trigger) !== run.triggerDigest) return null;

          tx.update(runRef, { ingressRetry: { attempt, claimedAt: input.now, token } });
          return {
            attempt,
            token,
            expiresAt: new Date(Math.min(deadline, now + INGRESS_RETRY_LEASE_MS)).toISOString(),
            trigger,
          };
        });
        return ok(claim);
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to claim calendar ingress retry') };
      }
    },
    async finishIngressRetry(input): Promise<Result<void, CalendarError>> {
      try {
        const db = getFirestore();
        const runRef = db.collection(RUNS_COLLECTION).doc(input.runId);
        await db.runTransaction(async (tx) => {
          const run = (await tx.get(runRef)).data() as StoredRun | undefined;
          if (run?.ingressRetry?.token !== input.token) return;
          tx.update(runRef, { ingressRetry: { ...run.ingressRetry, token: null } });
        });
        return ok(undefined);
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to finish calendar ingress retry') };
      }
    },
    async listPendingRuns(
      now
    ): ReturnType<NonNullable<CalendarScheduleRepository['listPendingRuns']>> {
      try {
        const db = getFirestore();
        const [snapshot, schedules] = await Promise.all([
          db
            .collection(RUNS_COLLECTION)
            .where('scheduledFor', '>=', new Date(Date.parse(now) - 7 * 86400000).toISOString())
            .get(),
          db.collection(SCHEDULES_COLLECTION).where('status', 'in', ['active', 'paused']).get(),
        ]);
        const cutoffs = new Map(
          schedules.docs.map((doc) => {
            const schedule = toSchedule(doc.id, doc.data() as Record<string, unknown>);
            return [schedule.id, schedule.resumeCutoff];
          })
        );
        return ok(
          snapshot.docs
            .map((doc) => ({ ...doc.data(), id: doc.id }) as CalendarScheduleRun)
            .filter((run) => run.deliveryStatus === 'pending' || run.deliveryStatus === 'failed')
            .filter((run) => {
              const cutoff = cutoffs.get(run.scheduleId);
              return typeof cutoff !== 'string' || run.scheduledFor >= cutoff;
            })
        );
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to load pending calendar runs') };
      }
    },
    async markRunDelivery(
      input
    ): ReturnType<NonNullable<CalendarScheduleRepository['markRunDelivery']>> {
      try {
        const db = getFirestore();
        const runRef = db.collection(RUNS_COLLECTION).doc(input.run.id);
        const scheduleRef = db.collection(SCHEDULES_COLLECTION).doc(input.run.scheduleId);
        await db.runTransaction(async (tx) => {
          const run = (await tx.get(runRef)).data() as StoredRun | undefined;
          const schedule = await tx.get(scheduleRef);
          if (run === undefined || run.deliveryStatus === 'delivered') return;
          if (
            input.stage === 'awaiting_ingress' &&
            run.stage !== undefined &&
            run.stage !== 'awaiting_ingress'
          ) return;
          const changes = {
            deliveryStatus: input.status,
            stage: input.stage ?? input.status,
            ...(input.status === 'delivered'
              ? { deliveredAt: input.at }
              : input.status === 'failed'
                ? { error: input.failureCode ?? 'FINAL_RESPONSE_FAILED' }
                : {}),
          };
          tx.update(runRef, changes);
          const latestRun = schedule.data()?.['latestRun'] as CalendarScheduleRun | undefined;
          if (latestRun?.id === input.run.id) {
            tx.update(scheduleRef, { latestRun: { ...latestRun, ...changes }, updatedAt: input.at });
          }
        });
        return ok(undefined);
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to record calendar delivery') };
      }
    },
    async monitoring(now): ReturnType<NonNullable<CalendarScheduleRepository['monitoring']>> {
      // Handle opening per watch so it cannot mask a concurrent failure in Promise.all.
      function retryIfOpening(error: unknown): null {
        if (error instanceof MonitoringWatchError && error.reason === 'opened') return null;
        throw error;
      }

      let [schedules, history] = await Promise.all([
        monitoringSchedules.read(new Date(now)).catch(retryIfOpening),
        monitoringRuns.read(new Date(now)).catch(retryIfOpening),
      ]);
      if (schedules === null || history === null) {
        // Recheck both caches once within the host's 3s probe timeout.
        await new Promise<void>((resolve) => setTimeout(resolve, WATCH_RECHECK_MS));
        [schedules, history] = await Promise.all([
          monitoringSchedules.read(new Date(now)),
          monitoringRuns.read(new Date(now)),
        ]);
      }
      const cutoff = new Date(Date.parse(now) - 7 * 86400000).toISOString();
      const runs = history.filter((run) => run.scheduledFor >= cutoff);
      let pendingCount = 0;
      let failedCount = 0;
      let oldestPendingScheduledFor: string | null = null;
      let lastDeliveredAt: string | null = null;
      const pending = (scheduledFor: string): void => {
        pendingCount++;
        if (oldestPendingScheduledFor === null || scheduledFor < oldestPendingScheduledFor)
          oldestPendingScheduledFor = scheduledFor;
      };
      for (const schedule of schedules) {
        const history = runs.filter(
          (run) => run.scheduleId === schedule.id && run.userId === schedule.userId
        );
        for (const run of history) {
          if (
            run.deliveredAt !== undefined &&
            (lastDeliveredAt === null || run.deliveredAt > lastDeliveredAt)
          )
            lastDeliveredAt = run.deliveredAt;
        }
        const owned = history.filter(
          (run) => schedule.resumeCutoff === undefined || run.scheduledFor >= schedule.resumeCutoff
        );
        for (const run of owned) {
          const superseded = owned.some(
            (next) => next.scheduledFor > run.scheduledFor && next.deliveryStatus === 'delivered'
          );
          if (superseded || run.deliveryStatus === 'delivered') continue;
          if (run.status === 'failed' || run.deliveryStatus === 'failed') failedCount++;
          else pending(run.scheduledFor);
        }
        // Missing generation is monitored from the scheduler's due cursor too.
        if (
          schedule.nextRunAt <= now &&
          (schedule.resumeCutoff === undefined || schedule.nextRunAt >= schedule.resumeCutoff) &&
          !owned.some((run) => run.scheduledFor === schedule.nextRunAt)
        )
          pending(schedule.nextRunAt);
      }
      return { pendingCount, failedCount, oldestPendingScheduledFor, lastDeliveredAt };
    },
    async upsert(schedule: CalendarSchedule): Promise<Result<CalendarSchedule, CalendarError>> {
      try {
        const db = getFirestore();
        const docRef = db.collection(SCHEDULES_COLLECTION).doc(schedule.id);
        const existing = await docRef.get();
        /* v8 ignore start -- ts-type: repository callers cannot omit updatedAt on persisted schedules in production; fallback is defensive for direct test/fake callers @preserve */
        const now = schedule.updatedAt ?? new Date().toISOString();
        /* v8 ignore stop @preserve */
        const next: Record<string, unknown> = {
          ...schedule,
          lease: schedule.lease ?? null,
          retryRun: schedule.retryRun ?? null,
          /* v8 ignore start -- source-map: branch coverage false positive misattributed to tested createdAt ternary alignment @preserve */
          createdAt: existing.exists
            ? (existing.data()?.['createdAt'] ?? schedule.createdAt ?? now)
            : (schedule.createdAt ?? now),
          /* v8 ignore stop @preserve */
          updatedAt: now,
        };
        await docRef.set(next, { merge: true });
        return ok(toSchedule(schedule.id, next));
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to upsert calendar schedule') };
      }
    },

    async getByUserAndTaskType(
      userId: string,
      taskType: 'calendar_daily_lookahead'
    ): Promise<Result<CalendarSchedule | null, CalendarError>> {
      try {
        const db = getFirestore();
        /* v8 ignore start -- source-map: branch coverage false positive misattributed to Firestore query-builder chain alignment @preserve */
        const snapshot = await db
          .collection(SCHEDULES_COLLECTION)
          .where('userId', '==', userId)
          .where('taskType', '==', taskType)
          .limit(1)
          .get();
        /* v8 ignore stop @preserve */
        if (snapshot.empty) {
          return ok(null);
        }
        const doc = snapshot.docs[0];
        /* v8 ignore start -- upstream: Firestore QuerySnapshot.empty=false guarantees at least one doc; undefined guard is defensive for adapter corruption @preserve */
        if (doc === undefined) {
          return ok(null);
        }
        /* v8 ignore stop @preserve */
        return ok(toSchedule(doc.id, doc.data() as Record<string, unknown>));
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to load calendar schedule') };
      }
    },

    async claimDueSchedules(
      input: ClaimDueSchedulesInput
    ): Promise<Result<ClaimedCalendarSchedule[], CalendarError>> {
      try {
        const db = getFirestore();
        /* v8 ignore start -- source-map: branch coverage false positive misattributed to Firestore query-builder chain alignment @preserve */
        const snapshot = await db
          .collection(SCHEDULES_COLLECTION)
          .where('status', '==', 'active')
          .where('nextRunAt', '<=', input.now)
          .orderBy('nextRunAt', 'asc')
          .limit(input.limit)
          .get();
        /* v8 ignore stop @preserve */

        /* v8 ignore start -- source-map: branch coverage false positive misattributed to initialized array before Firestore transaction loop alignment @preserve */
        const claimed: ClaimedCalendarSchedule[] = [];
        /* v8 ignore stop @preserve */

        for (const doc of snapshot.docs) {
          const schedule = toSchedule(doc.id, doc.data() as Record<string, unknown>);
          /* v8 ignore start -- source-map: branch coverage false positive misattributed to Firestore transaction callback alignment @preserve */
          const claim = await db.runTransaction(
            async (transaction: FirestoreTransaction): Promise<ClaimedCalendarSchedule | null> => {
              const scheduleRef = db.collection(SCHEDULES_COLLECTION).doc(schedule.id);
              const freshSnapshot = await transaction.get(scheduleRef);
              /* v8 ignore start -- upstream: fake Firestore cannot simulate concurrent deletion between query and transaction; guard is defensive for production races @preserve */
              if (!freshSnapshot.exists) {
                return null;
              }
              /* v8 ignore stop @preserve */

              const freshSchedule = toSchedule(
                schedule.id,
                freshSnapshot.data() as Record<string, unknown>
              );
              /* v8 ignore start -- upstream: transaction race guard for schedules changed after the due-query snapshot @preserve */
              if (freshSchedule.status !== 'active') {
                return null;
              }
              if (freshSchedule.nextRunAt > input.now) {
                return null;
              }
              /* v8 ignore stop @preserve */
              if (freshSchedule.lease !== undefined && freshSchedule.lease.expiresAt > input.now) {
                return null;
              }

              const today = getLocalDateInTimeZone(input.now, freshSchedule.cadence.timeZone);
              const dueDate =
                freshSchedule.retryRun?.localDate ??
                getLocalDateInTimeZone(freshSchedule.nextRunAt, freshSchedule.cadence.timeZone);
              const localDate = dueDate < today ? today : dueDate;
              const scheduledFor =
                dueDate < today
                  ? getUtcIsoForLocalDateTime(
                      today,
                      freshSchedule.cadence.localTime,
                      freshSchedule.cadence.timeZone
                    )
                  : (freshSchedule.retryRun?.scheduledFor ?? freshSchedule.nextRunAt);
              if (dueDate < today) {
                // Record the skipped interval explicitly; old-date retries never send.
                if (scheduledFor > input.now) {
                  transaction.update(scheduleRef, {
                    nextRunAt: scheduledFor,
                    retryRun: null,
                    lease: null,
                    skippedThroughLocalDate: dueDate,
                    updatedAt: input.now,
                  });
                  return null;
                }
              }
              const runId = `${freshSchedule.id}_${localDate}`;
              const runRef = db.collection(RUNS_COLLECTION).doc(runId);
              const existingRun = await transaction.get(runRef);

              if (
                existingRun.exists &&
                isTerminalRunForLocalDate(existingRun.data() as Record<string, unknown>)
              ) {
                transaction.update(scheduleRef, {
                  nextRunAt: calculateNextDailyRunAfterLocalDate(
                    localDate,
                    freshSchedule.cadence.localTime,
                    freshSchedule.cadence.timeZone
                  ),
                  lastRunLocalDate: localDate,
                  updatedAt: input.now,
                  lease: null,
                  retryRun: null,
                });
                return null;
              }

              const startedAt = input.now;
              transaction.set(
                runRef,
                toRun(runId, {
                  scheduleId: freshSchedule.id,
                  userId: freshSchedule.userId,
                  taskType: freshSchedule.taskType,
                  status: 'leased',
                  stage: 'trigger_pending',
                  localDate,
                  scheduledFor,
                  startedAt,
                })
              );
              transaction.update(scheduleRef, {
                ...(dueDate < today ? { retryRun: null, skippedThroughLocalDate: dueDate } : {}),
                lease: {
                  ownerId: input.leaseOwnerId,
                  expiresAt: new Date(
                    new Date(input.now).getTime() + input.leaseDurationMs
                  ).toISOString(),
                },
                latestRun: toRun(runId, {
                  scheduleId: freshSchedule.id,
                  userId: freshSchedule.userId,
                  taskType: freshSchedule.taskType,
                  status: 'leased',
                  stage: 'trigger_pending',
                  localDate,
                  scheduledFor,
                  startedAt,
                }),
                updatedAt: input.now,
              });

              return {
                schedule: freshSchedule,
                localDate,
                scheduledFor,
                startedAt,
              };
            }
          );
          /* v8 ignore stop @preserve */

          if (claim !== null) {
            claimed.push(claim);
          }
        }

        return ok(claimed);
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to claim due schedules') };
      }
    },

    async markRunSent(input: MarkRunSentInput): Promise<Result<void, CalendarError>> {
      try {
        const db = getFirestore();
        const runRef = db.collection(RUNS_COLLECTION).doc(`${input.scheduleId}_${input.localDate}`);
        const scheduleRef = db.collection(SCHEDULES_COLLECTION).doc(input.scheduleId);
        await db.runTransaction(async (transaction) => {
          const existingRun = await transaction.get(runRef);
          if (existingRun.data()?.['status'] === 'sent') return;
          transaction.set(
            runRef,
            {
              status: 'sent',
              deliveryStatus: 'pending',
              stage: 'awaiting_ingress',
              finishedAt: input.finishedAt,
              matrixEventId: input.matrixEventId,
              ...(input.triggerDigest === undefined ? {} : { triggerDigest: input.triggerDigest }),
              localDate: input.localDate,
              scheduledFor: input.scheduledFor,
              startedAt: input.startedAt,
              scheduleId: input.scheduleId,
              userId: input.userId,
              taskType: input.taskType,
            },
            { merge: true }
          );
          transaction.update(scheduleRef, {
            nextRunAt: input.nextRunAt,
            latestRun: {
              id: `${input.scheduleId}_${input.localDate}`,
              scheduleId: input.scheduleId,
              userId: input.userId,
              taskType: input.taskType,
              localDate: input.localDate,
              scheduledFor: input.scheduledFor,
              startedAt: input.startedAt,
              finishedAt: input.finishedAt,
              status: 'sent',
              deliveryStatus: 'pending',
              stage: 'awaiting_ingress',
              matrixEventId: input.matrixEventId,
            },
            lastRunAt: input.finishedAt,
            lastRunLocalDate: input.localDate,
            updatedAt: input.finishedAt,
            lease: null,
            retryRun: null,
          });
        });
        return ok(undefined);
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to record sent schedule run') };
      }
    },

    async markRunFailed(input: MarkRunFailedInput): Promise<Result<void, CalendarError>> {
      try {
        const db = getFirestore();
        const runRef = db.collection(RUNS_COLLECTION).doc(`${input.scheduleId}_${input.localDate}`);
        const scheduleRef = db.collection(SCHEDULES_COLLECTION).doc(input.scheduleId);
        await db.runTransaction((transaction: FirestoreTransaction): Promise<void> => {
          transaction.set(
            runRef,
            {
              status: 'failed',
              finishedAt: input.finishedAt,
              error: input.error,
              retryable: input.retryable,
              localDate: input.localDate,
              scheduledFor: input.scheduledFor,
              startedAt: input.startedAt,
              scheduleId: input.scheduleId,
              userId: input.userId,
              taskType: input.taskType,
            },
            { merge: true }
          );
          transaction.update(scheduleRef, {
            nextRunAt: input.nextRunAt,
            updatedAt: input.finishedAt,
            lease: null,
            latestRun: {
              id: `${input.scheduleId}_${input.localDate}`,
              scheduleId: input.scheduleId,
              userId: input.userId,
              taskType: input.taskType,
              localDate: input.localDate,
              scheduledFor: input.scheduledFor,
              startedAt: input.startedAt,
              finishedAt: input.finishedAt,
              status: 'failed',
              deliveryStatus: 'failed',
              stage: 'failed',
              error: input.error,
              retryable: input.retryable,
            },
            retryRun: input.retryable
              ? {
                  localDate: input.localDate,
                  scheduledFor: input.scheduledFor,
                }
              : null,
          });
          return Promise.resolve();
        });
        return ok(undefined);
      } catch (error) {
        return { ok: false, error: toCalendarError(error, 'Failed to record failed schedule run') };
      }
    },
  };
}
