import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import * as firestore from '@intexuraos/infra-firestore';
import { err, MonitoringWatchError, ok } from '@intexuraos/common-core';
import { createFakeFirestore, resetFirestore, setFirestore, getFirestoreSnapshotCacheDiagnostics } from '@intexuraos/infra-firestore';
import { createCalendarScheduleRepository } from '../../../infra/firestore/calendarScheduleRepository.js';
import { runDueSchedules, type CalendarSchedule, type WhatsAppScheduleClient } from '../../../domain/index.js';
import { FakeWhatsAppScheduleClient } from '../../fakes.js';

describe('calendarScheduleRepository', () => {
  let fakeFirestore: ReturnType<typeof createFakeFirestore>;

  function schedule(overrides: Partial<CalendarSchedule> = {}): CalendarSchedule {
    return {
      id: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      status: 'active',
      cadence: { type: 'daily', localTime: '09:15', timeZone: 'America/New_York' },
      payload: {
        prompt: 'Send me events that they have in the calendar in the next 24 hours.',
        target: 'intex_agent',
      },
      nextRunAt: '2026-07-04T13:15:00.000Z',
      schemaVersion: 1,
      ...overrides,
    };
  }

  beforeEach(() => {
    fakeFirestore = createFakeFirestore();
    setFirestore(fakeFirestore as unknown as Parameters<typeof setFirestore>[0]);
  });

  afterEach(() => {
    resetFirestore();
  });

  function lookaheadClient(): FakeWhatsAppScheduleClient & {
    getNotificationRunState: Mock<NonNullable<WhatsAppScheduleClient['getNotificationRunState']>>;
  } {
    return Object.assign(new FakeWhatsAppScheduleClient(), {
      getNotificationRunState: vi.fn<NonNullable<WhatsAppScheduleClient['getNotificationRunState']>>(
        async () => ok({ status: 'pending', stage: 'awaiting_ingress' })
      ),
    });
  }

  function tick(
    now: string,
    client: ReturnType<typeof lookaheadClient>,
    owner = now,
    clock?: () => string
  ): ReturnType<typeof runDueSchedules> {
    return runDueSchedules(
      { now: `2026-07-04T${now}.000Z`, batchSize: 1, leaseOwnerId: owner },
      {
        scheduleRepository: createCalendarScheduleRepository(),
        whatsAppScheduleClient: client,
        logger: { ...console, warn: vi.fn() },
        ...(clock === undefined ? {} : { now: clock }),
      }
    );
  }

  it('retries Matrix acceptance without ingress on two 15-minute ticks with the original payload', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());
    const client = lookaheadClient();
    expect(await tick('13:15:10', client)).toEqual({ ok: true, value: { claimed: 1, sent: 1, failed: 0 } });

    const assertRetryKeys = (keys: string[]): void => {
      expect(client.sendOutboundMatrixMessageCalls.map((call) => call.idempotencyKey)).toEqual(keys);
    };
    const initialKey = 'calendar:user-123_calendar_daily_lookahead:2026-07-04';
    await tick('13:19:00', client);
    assertRetryKeys([initialKey]);

    await Promise.all([tick('13:30:01', client, 'one'), tick('13:30:01', client, 'two')]);
    assertRetryKeys([initialKey, `${initialKey}:ingress-retry:1`]);
    await tick('13:45:01', client);
    assertRetryKeys([initialKey, `${initialKey}:ingress-retry:1`, `${initialKey}:ingress-retry:2`]);
    await tick('13:49:01', client);
    assertRetryKeys([initialKey, `${initialKey}:ingress-retry:1`, `${initialKey}:ingress-retry:2`]);
    const [initial, ...retries] = client.sendOutboundMatrixMessageCalls;
    for (const retry of retries) expect(retry).toEqual({ ...initial, idempotencyKey: retry.idempotencyKey });
    const stored = await repository.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(stored.ok && stored.value).toMatchObject({
      nextRunAt: '2026-07-05T13:15:00.000Z',
      latestRun: { deliveryStatus: 'pending', stage: 'awaiting_ingress', matrixEventId: '$event-123' },
    });
  });

  it.each(['paused', 'resume cutoff', 'expired', 'changed payload', 'processing', 'failed', 'legacy run'] as const)(
    'avoids a new Matrix event with %s',
    async (reason) => {
      const repository = createCalendarScheduleRepository();
      await repository.upsert(schedule());
      const client = lookaheadClient();
      if (reason === 'legacy run') {
        await repository.markRunSent({
          scheduleId: schedule().id, userId: 'user-123', taskType: 'calendar_daily_lookahead',
          localDate: '2026-07-04', scheduledFor: '2026-07-04T13:15:00.000Z',
          startedAt: '2026-07-04T13:15:10.000Z', finishedAt: '2026-07-04T13:15:10.000Z',
          matrixEventId: '$legacy', nextRunAt: '2026-07-05T13:15:00.000Z',
        });
      } else {
        await tick('13:15:10', client);
      }
      const nextRunAt = '2026-07-05T13:15:00.000Z';
      switch (reason) {
        case 'paused':
          await repository.upsert(schedule({ status: 'paused', nextRunAt }));
          break;
        case 'resume cutoff':
          await repository.upsert(schedule({ resumeCutoff: '2026-07-04T13:20:00.000Z', nextRunAt }));
          break;
        case 'changed payload':
          await repository.upsert(schedule({ payload: { target: 'intex_agent', prompt: 'New prompt' }, nextRunAt }));
          break;
        case 'processing':
          client.getNotificationRunState.mockResolvedValueOnce(ok({ status: 'pending', stage: 'processing' }));
          await tick('13:20:10', client);
          break;
        case 'failed':
          client.getNotificationRunState.mockResolvedValueOnce(ok({ status: 'failed', stage: 'failed' }));
          await tick('13:20:10', client);
          break;
      }
      expect((await tick(reason === 'expired' ? '14:05:10' : '13:30:01', client)).ok).toBe(true);
      expect(client.sendOutboundMatrixMessageCalls).toHaveLength(reason === 'legacy run' ? 0 : 1);
    }
  );

  it('reclaims the same Matrix transaction after an interrupted retry and leaves room for the second opportunity', async () => {
    await createCalendarScheduleRepository().upsert(schedule());
    const client = lookaheadClient();
    const interruptedClient = lookaheadClient();
    interruptedClient.sendOutboundMatrixMessage = vi.fn(async (message) => {
      // Matrix may already have accepted the request when the scheduler disappears.
      await client.sendOutboundMatrixMessage(message);
      throw new Error('interrupted');
    });
    await tick('13:15:10', client);
    await expect(tick('13:30:01', interruptedClient)).rejects.toThrow('interrupted');
    await tick('13:30:30', client);
    expect(client.sendOutboundMatrixMessageCalls).toHaveLength(2);
    await tick('13:45:01', client);
    await tick('14:00:01', client);
    expect(client.sendOutboundMatrixMessageCalls.map((call) => call.idempotencyKey)).toEqual([
      'calendar:user-123_calendar_daily_lookahead:2026-07-04',
      'calendar:user-123_calendar_daily_lookahead:2026-07-04:ingress-retry:1',
      'calendar:user-123_calendar_daily_lookahead:2026-07-04:ingress-retry:1',
      'calendar:user-123_calendar_daily_lookahead:2026-07-04:ingress-retry:2',
    ]);
  });

  it('checks for ingress again once the retry is claimed', async () => {
    await createCalendarScheduleRepository().upsert(schedule());
    const client = lookaheadClient();
    await tick('13:15:10', client);
    client.getNotificationRunState
      .mockResolvedValueOnce(ok({ status: 'pending', stage: 'awaiting_ingress' }))
      .mockResolvedValueOnce(ok({ status: 'pending', stage: 'processing' }));
    await tick('13:30:01', client);
    expect(client.sendOutboundMatrixMessageCalls).toHaveLength(1);
    const stored = await createCalendarScheduleRepository().getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(stored.ok && stored.value?.latestRun).toMatchObject({ deliveryStatus: 'pending', stage: 'processing' });
    await tick('13:45:01', client);
    expect(client.sendOutboundMatrixMessageCalls).toHaveLength(1);
  });

  it('spaces the second attempt after a late, unsuccessful first retry', async () => {
    await createCalendarScheduleRepository().upsert(schedule());
    const client = lookaheadClient();
    await tick('13:15:10', client);
    client.setSendOutboundMatrixMessageResult(err(new Error('temporary Matrix failure')));
    expect((await tick('13:47:01', client)).ok).toBe(true);
    expect(client.sendOutboundMatrixMessageCalls).toHaveLength(2);
    await tick('13:48:01', client);
    expect(client.sendOutboundMatrixMessageCalls).toHaveLength(2);
    await tick('14:00:01', client);
    expect(client.sendOutboundMatrixMessageCalls[2]?.idempotencyKey).toBe(
      'calendar:user-123_calendar_daily_lookahead:2026-07-04:ingress-retry:2'
    );
  });

  it('drops a retry when its window expires during the ingress recheck', async () => {
    await createCalendarScheduleRepository().upsert(schedule());
    const client = lookaheadClient();
    await tick('13:15:10', client);
    let now = '2026-07-04T14:05:08.000Z';
    client.getNotificationRunState
      .mockResolvedValueOnce(ok({ status: 'pending', stage: 'awaiting_ingress' }))
      .mockImplementationOnce(async () => {
        now = '2026-07-04T14:05:10.000Z';
        return ok({ status: 'pending', stage: 'awaiting_ingress' });
      });
    await tick('14:05:08', client, 'worker', () => now);
    expect(client.getNotificationRunState).toHaveBeenCalledTimes(2);
    expect(client.sendOutboundMatrixMessageCalls).toHaveLength(1);
  });

  it('rechecks the resume cutoff after reading the pending run', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());
    const client = lookaheadClient();
    await tick('13:15:10', client);
    client.getNotificationRunState.mockImplementationOnce(async () => {
      await repository.upsert(schedule({
        resumeCutoff: '2026-07-04T13:20:00.000Z',
        nextRunAt: '2026-07-05T13:15:00.000Z',
      }));
      return ok({ status: 'pending', stage: 'awaiting_ingress' });
    });
    expect((await tick('13:30:01', client)).ok).toBe(true);
    expect(client.getNotificationRunState).toHaveBeenCalledTimes(1);
    expect(client.sendOutboundMatrixMessageCalls).toHaveLength(1);
  });

  it('keeps an expired worker from finishing a subsequently claimed retry', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());
    const client = lookaheadClient();
    await tick('13:15:10', client);
    const input = {
      runId: 'user-123_calendar_daily_lookahead_2026-07-04',
      scheduleId: 'user-123_calendar_daily_lookahead',
    };
    const first = await repository.claimIngressRetry?.({ ...input, now: '2026-07-04T13:30:01.000Z' });
    if (first?.ok !== true || first.value === null) throw new Error('expected initial retry lease');
    const second = await repository.claimIngressRetry?.({ ...input, now: '2026-07-04T13:32:01.000Z' });
    expect(second?.ok && second.value).toMatchObject({ attempt: 1 });
    expect(second?.ok && second.value?.token).not.toBe(first.value.token);
    await repository.finishIngressRetry?.({ runId: input.runId, token: first.value.token });
    const reclaimed = await repository.claimIngressRetry?.({ ...input, now: '2026-07-04T13:34:01.000Z' });
    expect(reclaimed?.ok && reclaimed.value).toMatchObject({ attempt: 1 });
  });

  it.each(['claim', 'recheck', 'finish'] as const)(
    'reports a failure during the ingress retry %s',
    async (operation) => {
      await createCalendarScheduleRepository().upsert(schedule());
      const client = lookaheadClient();
      await tick('13:15:10', client);
      if (operation === 'claim') {
        client.getNotificationRunState.mockImplementationOnce(async () => {
          fakeFirestore.configure({ errorToThrow: new Error('retry claim unavailable') });
          return ok({ status: 'pending', stage: 'awaiting_ingress' });
        });
      } else if (operation === 'recheck') {
        client.getNotificationRunState
          .mockResolvedValueOnce(ok({ status: 'pending', stage: 'awaiting_ingress' }))
          .mockResolvedValueOnce(err(new Error('retry observation unavailable')));
      } else {
        const send = client.sendOutboundMatrixMessage.bind(client);
        client.sendOutboundMatrixMessage = vi.fn(async (message) => {
          const result = await send(message);
          fakeFirestore.configure({ errorToThrow: new Error('retry completion unavailable') });
          return result;
        });
      }
      const errors = {
        claim: 'retry claim unavailable',
        recheck: 'Failed to observe notification delivery',
        finish: 'retry completion unavailable',
      };
      expect(await tick('13:30:01', client)).toEqual({
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: errors[operation] },
      });
      expect(client.sendOutboundMatrixMessageCalls).toHaveLength(operation === 'finish' ? 2 : 1);
    }
  );

  describe('monitoring during Firestore reconnects', () => {
    const now = '2026-07-04T14:00:00.000Z';

    function watchedRepository(): {
      repo: ReturnType<typeof createCalendarScheduleRepository>;
      schedules: Mock<() => Promise<CalendarSchedule[]>>;
      runs: Mock<() => Promise<never[]>>;
    } {
      vi.useFakeTimers();
      const schedules = vi.fn<() => Promise<CalendarSchedule[]>>().mockResolvedValue([]);
      const runs = vi.fn<() => Promise<never[]>>().mockResolvedValue([]);
      vi.spyOn(firestore, 'createFirestoreSnapshotCache')
        .mockReturnValueOnce({ read: schedules, close: vi.fn(), diagnostics: vi.fn() })
        .mockReturnValueOnce({ read: runs, close: vi.fn(), diagnostics: vi.fn() });
      return { repo: createCalendarScheduleRepository(), schedules, runs };
    }

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it.each([40, 102])('rechecks both watches after a transient run gap at %i ms', async (age) => {
      const { repo, schedules, runs } = watchedRepository();
      runs.mockRejectedValueOnce(new MonitoringWatchError('opened', age, false));
      schedules.mockResolvedValueOnce([]).mockResolvedValueOnce([schedule()]);
      const result = expect(repo.monitoring?.(now)).resolves.toMatchObject({ pendingCount: 1 });
      await vi.advanceTimersByTimeAsync(999);
      expect(runs).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(runs).toHaveBeenCalledTimes(2);
      expect(schedules).toHaveBeenCalledTimes(2);
    });

    it('surfaces the latest error if a schedule watch is still opening after one retry', async () => {
      const { repo, schedules } = watchedRepository();
      const latest = new MonitoringWatchError('opened', 1073, false);
      schedules.mockRejectedValueOnce(new MonitoringWatchError('opened', 73, false))
        .mockRejectedValue(latest);
      const result = expect(repo.monitoring?.(now)).rejects.toBe(latest);
      await vi.advanceTimersByTimeAsync(1000);
      await result;
      expect(schedules).toHaveBeenCalledTimes(2);
    });

    it.each(['schedules', 'runs'])(
      'reports a disconnect immediately when %s is opening',
      async (opening) => {
        const { repo, schedules, runs } = watchedRepository();
        const opened = new MonitoringWatchError('opened', 40, false);
        const disconnected = new MonitoringWatchError('disconnected', 100, false);
        schedules.mockRejectedValueOnce(opening === 'schedules' ? opened : disconnected);
        runs.mockRejectedValueOnce(opening === 'runs' ? opened : disconnected);

        await expect(repo.monitoring?.(now)).rejects.toBe(disconnected);
        expect(schedules).toHaveBeenCalledTimes(1);
        expect(runs).toHaveBeenCalledTimes(1);
      }
    );

    it.each(['disconnected', 'stale', 'filter', 'reset'] as const)(
      'reports %s immediately',
      async (reason) => {
        const { repo, schedules } = watchedRepository();
        const error = new MonitoringWatchError(reason, 100, false);
        schedules.mockRejectedValueOnce(error);
        await expect(repo.monitoring?.(now)).rejects.toBe(error);
        expect(schedules).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('watches monitoring once while due schedules and seven-day expiry advance without writes', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule({ nextRunAt: '2026-07-05T13:15:00.000Z' }));
    fakeFirestore.seedCollection('calendar_schedule_runs', [{ id: 'old', data: {
      scheduleId: schedule().id, userId: 'user-123', scheduledFor: '2026-06-28T14:00:00.000Z',
      status: 'failed', deliveryStatus: 'failed',
    } }]);
    const before = getFirestoreSnapshotCacheDiagnostics();
    expect(await repository.monitoring?.('2026-07-04T14:00:00.000Z')).toMatchObject({ failedCount: 1, pendingCount: 0 });
    for (let poll = 0; poll < 500; poll++)
      expect(await repository.monitoring?.('2026-07-06T14:00:00.000Z')).toMatchObject({ failedCount: 0, pendingCount: 1 });
    expect(getFirestoreSnapshotCacheDiagnostics().queryStarts - before.queryStarts).toBe(2);
  });

  it('skips old local dates after a multi-day outage and claims today once', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(
      schedule({
        cadence: { type: 'daily', localTime: '15:30', timeZone: 'Europe/Warsaw' },
        nextRunAt: '2026-10-08T13:30:00.000Z',
        retryRun: { localDate: '2026-10-08', scheduledFor: '2026-10-08T13:30:00.000Z' },
      })
    );
    const input = {
      now: '2026-10-12T14:00:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker',
      leaseDurationMs: 900000,
    };
    const result = await repository.claimDueSchedules(input);
    expect(result.ok && result.value.map((run) => run.localDate)).toEqual(['2026-10-12']);
    expect(result.ok && result.value[0]?.scheduledFor).toBe('2026-10-12T13:30:00.000Z');
    const repeated = await repository.claimDueSchedules(input);
    expect(repeated.ok && repeated.value).toEqual([]);
  });

  it('advances an overdue old date without sending before today scheduled time', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(
      schedule({
        cadence: { type: 'daily', localTime: '15:30', timeZone: 'Europe/Warsaw' },
        nextRunAt: '2026-10-08T13:30:00.000Z',
      })
    );
    const result = await repository.claimDueSchedules({
      now: '2026-10-12T10:00:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker',
      leaseDurationMs: 900000,
    });
    expect(result.ok && result.value).toEqual([]);
    const saved = await repository.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(saved.ok && saved.value?.nextRunAt).toBe('2026-10-12T13:30:00.000Z');
  });

  it('keeps the oldest pending delivery visible when the next daily run is due', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());
    await repository.markRunSent({
      scheduleId: schedule().id,
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
      finishedAt: '2026-07-04T13:15:01.000Z',
      matrixEventId: 'event',
      nextRunAt: '2026-07-05T13:15:00.000Z',
    });
    expect(await repository.monitoring?.('2026-07-05T13:30:00.000Z')).toMatchObject({
      pendingCount: 2,
      oldestPendingScheduledFor: '2026-07-04T13:15:00.000Z',
    });
  });

  it('upserts and looks up a schedule by user and task type', async () => {
    const repository = createCalendarScheduleRepository();

    const created = await repository.upsert(schedule());

    expect(created.ok).toBe(true);

    const loaded = await repository.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');

    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value).not.toBeNull();
      expect(loaded.value?.cadence).toEqual({
        type: 'daily',
        localTime: '09:15',
        timeZone: 'America/New_York',
      });
    }
  });

  it('preserves createdAt on updates and uses provided createdAt on inserts', async () => {
    const repository = createCalendarScheduleRepository();

    const inserted = await repository.upsert(
      schedule({
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-04T00:00:00.000Z',
      })
    );
    expect(inserted.ok).toBe(true);
    if (inserted.ok) {
      expect(inserted.value.createdAt).toBe('2026-07-01T00:00:00.000Z');
    }

    const updated = await repository.upsert(
      schedule({
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-05T00:00:00.000Z',
      })
    );

    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.value.createdAt).toBe('2026-07-01T00:00:00.000Z');
      expect(updated.value.updatedAt).toBe('2026-07-05T00:00:00.000Z');
    }
  });

  it('clears stale retry and lease state when a schedule is upserted without them', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());

    await repository.markRunFailed({
      scheduleId: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
      finishedAt: '2026-07-04T13:15:05.000Z',
      error: 'socket hang up',
      retryable: true,
      nextRunAt: '2026-07-04T13:30:00.000Z',
    });
    await repository.upsert(
      schedule({
        cadence: { type: 'daily', localTime: '10:00', timeZone: 'America/New_York' },
        nextRunAt: '2026-07-04T14:00:00.000Z',
      })
    );

    const loaded = await repository.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');

    expect(loaded.ok).toBe(true);
    if (loaded.ok && loaded.value !== null) {
      expect(loaded.value.retryRun).toBeUndefined();
      expect(loaded.value.lease).toBeUndefined();
      expect(loaded.value.cadence.localTime).toBe('10:00');
    }
  });

  it('returns null when no schedule exists for the user and task type', async () => {
    const repository = createCalendarScheduleRepository();

    const loaded = await repository.getByUserAndTaskType(
      'missing-user',
      'calendar_daily_lookahead'
    );

    expect(loaded).toEqual({ ok: true, value: null });
  });

  it('normalizes malformed stored schedule fields defensively', async () => {
    const repository = createCalendarScheduleRepository();
    fakeFirestore.seedCollection('calendar_schedules', [
      {
        id: 'malformed_calendar_daily_lookahead',
        data: {
          userId: '',
          taskType: 'calendar_daily_lookahead',
          status: 'paused',
          cadence: null,
          payload: null,
          nextRunAt: 456,
          lastRunAt: 789,
          lastRunLocalDate: false,
          createdAt: null,
          updatedAt: null,
          lease: { ownerId: 123, expiresAt: false },
        },
      },
    ]);

    const loaded = await repository.getByUserAndTaskType('', 'calendar_daily_lookahead');

    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value).toMatchObject({
        id: 'malformed_calendar_daily_lookahead',
        userId: '',
        status: 'paused',
        cadence: { type: 'daily', localTime: '', timeZone: '' },
        payload: {
          prompt: '',
          target: 'intex_agent',
        },
        nextRunAt: '',
        lease: { ownerId: '', expiresAt: '' },
      });
    }
  });

  it('normalizes malformed due schedule identity and retry fields defensively', async () => {
    const repository = createCalendarScheduleRepository();
    fakeFirestore.seedCollection('calendar_schedules', [
      {
        id: 'malformed_due_calendar_daily_lookahead',
        data: {
          userId: 123,
          taskType: 'calendar_daily_lookahead',
          status: 'active',
          cadence: { localTime: '09:15', timeZone: 'America/New_York' },
          payload: {
            prompt: 'Send me events that they have in the calendar in the next 24 hours.',
          },
          nextRunAt: '2026-07-04T13:15:00.000Z',
          retryRun: {
            localDate: false,
            scheduledFor: 456,
          },
        },
      },
    ]);

    const claim = await repository.claimDueSchedules({
      now: '2026-07-04T13:15:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });

    expect(claim.ok).toBe(true);
    if (claim.ok) {
      expect(claim.value[0]?.schedule).toMatchObject({
        id: 'malformed_due_calendar_daily_lookahead',
        userId: '',
        retryRun: {
          localDate: '',
          scheduledFor: '',
        },
      });
    }
  });

  it('does not claim schedules that became inactive or not yet due before the transaction', async () => {
    const repository = createCalendarScheduleRepository();
    fakeFirestore.seedCollection('calendar_schedules', [
      {
        id: 'paused_calendar_daily_lookahead',
        data: schedule({
          id: 'paused_calendar_daily_lookahead',
          userId: 'paused',
          status: 'paused',
        }),
      },
      {
        id: 'future_calendar_daily_lookahead',
        data: schedule({
          id: 'future_calendar_daily_lookahead',
          userId: 'future',
          nextRunAt: '2026-07-04T13:16:00.000Z',
        }),
      },
    ]);

    const claim = await repository.claimDueSchedules({
      now: '2026-07-04T13:15:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });

    expect(claim).toEqual({ ok: true, value: [] });
  });

  it('claims due schedules with a lease and does not reclaim while the lease is active', async () => {
    const repository = createCalendarScheduleRepository();

    await repository.upsert(schedule());

    const firstClaim = await repository.claimDueSchedules({
      now: '2026-07-04T13:15:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });

    expect(firstClaim.ok).toBe(true);
    if (firstClaim.ok) {
      expect(firstClaim.value).toHaveLength(1);
      expect(firstClaim.value[0]).toMatchObject({
        localDate: '2026-07-04',
        scheduledFor: '2026-07-04T13:15:00.000Z',
      });
    }

    const secondClaim = await repository.claimDueSchedules({
      now: '2026-07-04T13:15:30.000Z',
      limit: 10,
      leaseOwnerId: 'worker-b',
      leaseDurationMs: 60_000,
    });

    expect(secondClaim.ok).toBe(true);
    if (secondClaim.ok) {
      expect(secondClaim.value).toHaveLength(0);
    }
  });

  it('reclaims a due schedule after the lease expires', async () => {
    const repository = createCalendarScheduleRepository();

    await repository.upsert(
      schedule({
        lease: { ownerId: 'worker-a', expiresAt: '2026-07-04T13:15:10.000Z' },
      })
    );

    const claim = await repository.claimDueSchedules({
      now: '2026-07-04T13:16:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker-b',
      leaseDurationMs: 60_000,
    });

    expect(claim.ok).toBe(true);
    if (claim.ok) {
      expect(claim.value).toHaveLength(1);
    }
  });

  it('records sent runs and updates the schedule cursor', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());

    const claim = await repository.claimDueSchedules({
      now: '2026-07-04T13:15:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;

    await repository.markRunSent({
      scheduleId: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: claim.value[0]?.startedAt ?? '2026-07-04T13:15:00.000Z',
      finishedAt: '2026-07-04T13:15:05.000Z',
      matrixEventId: '$event-1',
      nextRunAt: '2026-07-05T13:15:00.000Z',
    });

    const loaded = await repository.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(loaded.ok).toBe(true);
    if (loaded.ok && loaded.value !== null) {
      expect(loaded.value.lastRunLocalDate).toBe('2026-07-04');
      expect(loaded.value.nextRunAt).toBe('2026-07-05T13:15:00.000Z');
    }
  });

  it('records failed runs and prevents duplicate local-date sends', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());

    await repository.markRunFailed({
      scheduleId: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
      finishedAt: '2026-07-04T13:15:05.000Z',
      error: 'Matrix outbound mapping missing',
      retryable: false,
      nextRunAt: '2026-07-05T13:15:00.000Z',
    });

    const claim = await repository.claimDueSchedules({
      now: '2026-07-04T13:15:10.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });

    expect(claim.ok).toBe(true);
    if (claim.ok) {
      expect(claim.value).toHaveLength(0);
    }
  });

  it('reclaims retryable failed runs for the same local date', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(schedule());

    await repository.markRunFailed({
      scheduleId: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
      finishedAt: '2026-07-04T13:15:05.000Z',
      error: 'socket hang up',
      retryable: true,
      nextRunAt: '2026-07-04T13:30:00.000Z',
    });

    const claim = await repository.claimDueSchedules({
      now: '2026-07-04T13:30:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });

    expect(claim.ok).toBe(true);
    if (claim.ok) {
      expect(claim.value).toHaveLength(1);
      expect(claim.value[0]).toMatchObject({
        localDate: '2026-07-04',
        scheduledFor: '2026-07-04T13:15:00.000Z',
      });
    }
  });

  it('skips previous-date retries across local midnight', async () => {
    const repository = createCalendarScheduleRepository();
    await repository.upsert(
      schedule({
        cadence: { type: 'daily', localTime: '23:45', timeZone: 'America/New_York' },
        nextRunAt: '2026-07-05T03:45:00.000Z',
      })
    );

    await repository.markRunFailed({
      scheduleId: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-05T03:45:00.000Z',
      startedAt: '2026-07-05T03:45:00.000Z',
      finishedAt: '2026-07-05T03:45:05.000Z',
      error: 'socket hang up',
      retryable: true,
      nextRunAt: '2026-07-05T04:05:00.000Z',
    });

    const claim = await repository.claimDueSchedules({
      now: '2026-07-05T04:05:00.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });

    expect(claim.ok).toBe(true);
    if (claim.ok) {
      expect(claim.value).toEqual([]);
    }
  });

  it('skips duplicate local-date claims when a run already exists', async () => {
    const repository = createCalendarScheduleRepository();
    fakeFirestore.seedCollection('calendar_schedules', [
      { id: 'user-123_calendar_daily_lookahead', data: schedule() },
    ]);
    fakeFirestore.seedCollection('calendar_schedule_runs', [
      {
        id: 'user-123_calendar_daily_lookahead_2026-07-04',
        data: {
          scheduleId: 'user-123_calendar_daily_lookahead',
          userId: 'user-123',
          taskType: 'calendar_daily_lookahead',
          status: 'sent',
          localDate: '2026-07-04',
          scheduledFor: '2026-07-04T13:15:00.000Z',
          startedAt: '2026-07-04T13:15:00.000Z',
        },
      },
    ]);

    const claim = await repository.claimDueSchedules({
      now: '2026-07-04T13:15:10.000Z',
      limit: 10,
      leaseOwnerId: 'worker-a',
      leaseDurationMs: 60_000,
    });

    expect(claim.ok).toBe(true);
    if (claim.ok) {
      expect(claim.value).toHaveLength(0);
    }
    const loaded = await repository.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(loaded.ok).toBe(true);
    if (loaded.ok && loaded.value !== null) {
      expect(loaded.value.lastRunLocalDate).toBe('2026-07-04');
      expect(loaded.value.nextRunAt).toBe('2026-07-05T13:15:00.000Z');
    }
  });

  it('returns errors when marking sent or failed runs cannot write', async () => {
    const repository = createCalendarScheduleRepository();
    fakeFirestore.configure({ errorToThrow: new Error('firestore unavailable') });

    const sent = await repository.markRunSent({
      scheduleId: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
      finishedAt: '2026-07-04T13:15:05.000Z',
      matrixEventId: '$event-1',
      nextRunAt: '2026-07-05T13:15:00.000Z',
    });
    const failed = await repository.markRunFailed({
      scheduleId: 'user-123_calendar_daily_lookahead',
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
      finishedAt: '2026-07-04T13:15:05.000Z',
      error: 'Matrix setup required',
      retryable: false,
      nextRunAt: '2026-07-05T13:15:00.000Z',
    });

    expect(sent.ok).toBe(false);
    expect(failed.ok).toBe(false);
  });
  it('shows an active trigger lease, records processing/delivery and preserves delivered against late failures', async () => {
    const repo = createCalendarScheduleRepository();
    await repo.upsert(schedule());
    await repo.claimDueSchedules({
      now: '2026-07-04T13:15:10.000Z',
      limit: 1,
      leaseOwnerId: 'w',
      leaseDurationMs: 900000,
    });
    const leased = await repo.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(leased.ok && leased.value?.latestRun).toMatchObject({
      status: 'leased',
      stage: 'trigger_pending',
    });
    await repo.markRunSent({
      scheduleId: schedule().id,
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:10.000Z',
      finishedAt: '2026-07-04T13:15:11.000Z',
      matrixEventId: 'event',
      nextRunAt: '2026-07-05T13:15:00.000Z',
    });
    const pending = await repo.listPendingRuns?.('2026-07-04T14:00:00.000Z');
    const run = pending?.ok ? pending.value[0] : undefined;
    if (run === undefined) throw new Error('missing run');
    expect(
      await repo.markRunDelivery?.({
        run,
        status: 'pending',
        stage: 'processing',
        at: '2026-07-04T13:16:00.000Z',
      })
    ).toEqual({ ok: true, value: undefined });
    const processing = await repo.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(processing.ok && processing.value?.latestRun).toMatchObject({
      deliveryStatus: 'pending',
      stage: 'processing',
    });
    await repo.markRunDelivery?.({
      run,
      status: 'delivered',
      stage: 'delivered',
      at: '2026-07-04T13:17:00.000Z',
    });
    await repo.markRunDelivery?.({ run, status: 'failed', at: '2026-07-04T13:18:00.000Z' });
    expect(await repo.monitoring?.('2026-07-04T13:20:00.000Z')).toEqual({
      pendingCount: 0,
      failedCount: 0,
      oldestPendingScheduledFor: null,
      lastDeliveredAt: '2026-07-04T13:17:00.000Z',
    });
    expect(await repo.listPendingRuns?.('2026-07-04T14:00:00.000Z')).toEqual({
      ok: true,
      value: [],
    });
  });
  it('reports delivery failures until a later delivery supersedes them and propagates storage errors', async () => {
    const repo = createCalendarScheduleRepository();
    await repo.upsert(schedule());
    const failed = {
      id: schedule().id + '_2026-07-04',
      scheduleId: schedule().id,
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead' as const,
      status: 'sent' as const,
      deliveryStatus: 'pending' as const,
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
    };
    fakeFirestore.seedCollection('calendar_schedule_runs', [{ id: failed.id, data: failed }]);
    await repo.markRunDelivery?.({ run: failed, status: 'failed', at: failed.startedAt });
    const unresolved = await repo.listPendingRuns?.('2026-07-04T14:00:00.000Z');
    expect(unresolved?.ok && unresolved.value).toHaveLength(1);
    expect((await repo.monitoring?.('2026-07-04T14:00:00.000Z'))?.failedCount).toBe(1);
    fakeFirestore.seedCollection('calendar_schedule_runs', [
      { id: failed.id, data: { ...failed, deliveryStatus: 'failed' } },
      {
        id: 'later',
        data: {
          ...failed,
          id: 'later',
          scheduledFor: '2026-07-05T13:15:00.000Z',
          deliveryStatus: 'delivered',
          deliveredAt: '2026-07-05T13:16:00.000Z',
        },
      },
    ]);
    expect((await repo.monitoring?.('2026-07-05T14:00:00.000Z'))?.failedCount).toBe(0);
    await repo.markRunDelivery?.({
      run: { ...failed, id: 'absent' },
      status: 'failed',
      failureCode: 'ABSENT',
      at: failed.startedAt,
    });
    fakeFirestore.configure({ errorToThrow: new Error('storage unavailable') });
    expect((await repo.listPendingRuns?.('2026-07-04T14:00:00.000Z'))?.ok).toBe(false);
    expect(
      (
        await repo.markRunDelivery?.({
          run: failed,
          status: 'failed',
          failureCode: 'FAIL',
          at: failed.startedAt,
        })
      )?.ok
    ).toBe(false);
    await expect(repo.monitoring?.(failed.startedAt)).rejects.toThrow('storage unavailable');
  });
  it('keeps the newest delivery timestamp and excludes due cursors before the resume cutoff', async () => {
    const repo = createCalendarScheduleRepository();
    const cutoff = '2026-07-05T12:00:00.000Z';
    await repo.upsert(schedule({ nextRunAt: '2026-07-04T13:15:00.000Z', resumeCutoff: cutoff }));
    const run = {
      scheduleId: schedule().id,
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead',
      status: 'sent',
      deliveryStatus: 'delivered',
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
    };
    fakeFirestore.seedCollection('calendar_schedule_runs', [
      { id: 'newer-delivery', data: { ...run, deliveredAt: '2026-07-04T15:00:00.000Z' } },
      { id: 'older-delivery', data: { ...run, deliveredAt: '2026-07-04T14:00:00.000Z' } },
    ]);
    expect(await repo.monitoring?.(cutoff)).toEqual({
      pendingCount: 0,
      failedCount: 0,
      oldestPendingScheduledFor: null,
      lastDeliveredAt: '2026-07-04T15:00:00.000Z',
    });
  });

  it('excludes pre-resume pending and failed runs from monitoring and reconciliation while preserving history', async () => {
    const repo = createCalendarScheduleRepository();
    const cutoff = '2026-07-05T12:00:00.000Z';
    const previous = {
      id: 'old-pending',
      scheduleId: schedule().id,
      userId: 'user-123',
      taskType: 'calendar_daily_lookahead' as const,
      status: 'sent' as const,
      deliveryStatus: 'pending' as const,
      localDate: '2026-07-04',
      scheduledFor: '2026-07-04T13:15:00.000Z',
      startedAt: '2026-07-04T13:15:00.000Z',
    };
    const failed = { ...previous, id: 'old-failed', deliveryStatus: 'failed' as const };
    const boundary = { ...previous, id: 'boundary', scheduledFor: cutoff };
    await repo.upsert(schedule({ nextRunAt: '2026-07-05T13:15:00.000Z', resumeCutoff: cutoff }));
    fakeFirestore.seedCollection('calendar_schedule_runs', [
      { id: previous.id, data: previous },
      { id: failed.id, data: failed },
    ]);
    expect(await repo.monitoring?.(cutoff)).toEqual({
      pendingCount: 0,
      failedCount: 0,
      oldestPendingScheduledFor: null,
      lastDeliveredAt: null,
    });
    expect(await repo.listPendingRuns?.(cutoff)).toEqual({ ok: true, value: [] });
    const stored = await repo.getByUserAndTaskType('user-123', 'calendar_daily_lookahead');
    expect(stored.ok && stored.value?.resumeCutoff).toBe(cutoff);
    const retained = await fakeFirestore.collection('calendar_schedule_runs').get();
    expect(retained.docs.map((doc) => ({ id: doc.id, data: doc.data() }))).toEqual([
      { id: previous.id, data: previous },
      { id: failed.id, data: failed },
    ]);
    fakeFirestore.seedCollection('calendar_schedule_runs', [{ id: boundary.id, data: boundary }]);
    expect(await repo.listPendingRuns?.(cutoff)).toEqual({ ok: true, value: [boundary] });
    expect(await repo.monitoring?.(cutoff)).toMatchObject({ pendingCount: 1, failedCount: 0 });
  });
});
