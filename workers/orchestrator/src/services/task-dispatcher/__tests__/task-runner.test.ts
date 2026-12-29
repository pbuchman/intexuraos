import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TaskRunner } from '../task-runner.js';
import type { RuntimeEvent } from '../../runtime/index.js';
import { makeContextHarness, makeTask, type ContextHarness } from './fixtures.js';

describe('TaskRunner', () => {
  let harness: ContextHarness;
  let runner: TaskRunner;

  beforeEach(() => {
    harness = makeContextHarness();
    runner = new TaskRunner(harness.ctx);
  });

  describe('startWorkerAttempt', () => {
    it.each([false, true])('rejects a disabled type before starting or resuming (continue=%s)', async (continueSession) => {
      harness.ctx.isolation.workerTypePolicy = { isEnabled: (): boolean => false, withStart: vi.fn() };
      const task = makeTask({ runtimeSessionId: 'old-session' });
      const result = await runner.startWorkerAttempt(task, { prompt: 'probe', continueSession });
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('sonnet') } });
      expect(harness.pullImage).not.toHaveBeenCalled();
      expect(harness.createWorker).not.toHaveBeenCalled();
    });

    it('checks policy again after pulling the image before creating the worker', async () => {
      const refusal = new Error('sonnet disabled during image pull');
      const withStart = vi.fn().mockRejectedValue(refusal);
      harness.ctx.isolation.workerTypePolicy = { isEnabled: (): boolean => true, withStart };
      const result = await runner.startWorkerAttempt(makeTask(), { prompt: 'probe', continueSession: false });
      expect(harness.pullImage).toHaveBeenCalledOnce();
      expect(withStart).toHaveBeenCalledWith('sonnet', expect.any(Function));
      expect(harness.createWorker).not.toHaveBeenCalled();
      expect(result).toEqual({ ok: false, error: refusal });
    });

    it('happy path: pulls image, creates container, registers state, returns success', async () => {
      const task = makeTask();

      const result = await runner.startWorkerAttempt(task, {
        prompt: 'do thing',
        continueSession: false,
      });

      expect(result).toEqual({ ok: true, containerId: 'cont-abc' });
      expect(harness.pullImage).toHaveBeenCalledTimes(1);
      expect(harness.createWorker).toHaveBeenCalledTimes(1);
      // Activity timer started for the new attempt.
      expect(harness.activityTimeoutManager.start).toHaveBeenCalledWith('task-1');
      // attemptStartedAt + lastOutputAt registered for monitor heuristics.
      expect(harness.ctx.attemptStartedAt.has('task-1')).toBe(true);
      expect(harness.ctx.lastOutputAt.has('task-1')).toBe(true);
    });

    it.each([
      ['sentry', 'https://home-dev.example.ts.net:8443', true],
      ['sentry', 'https://Home-Dev.Example.ts.net:8443', true],
      ['sentry', 'https://another.example.ts.net:8443', false],
      ['sentry', 'http://home-dev.example.ts.net:8443', false],
      ['execution', 'https://home-dev.example.ts.net:8443', false],
    ] as const)(
      'limits worker credentials to matching Sentry tasks (%s, %s)',
      async (agentType, origin, expected) => {
        const task = makeTask({
          agentType,
          sentryIssue: {
            organizationSlug: 'intexuraos',
            projectSlug: 'intexuraos-backend',
            issueId: '42',
            issueUrl: `${origin}/organizations/intexuraos/issues/42/`,
            title: 'Controlled fault',
            action: 'created',
            receivedAt: '2026-06-28T12:00:00.000Z',
          },
        });
        await runner.startWorkerAttempt(task, { prompt: 'probe', continueSession: false });
        expect(harness.createWorker).toHaveBeenCalledWith(
          expect.objectContaining({ requiresErrorHub: expected })
        );
      }
    );

    it('routes a fresh Sentry retry to the original event and checks for a prior fix', async () => {
      vi.stubEnv('INTEXURAOS_ERROR_HUB_HOST', 'home-dev.example.ts.net:8443');
      try {
        const task = makeTask({
          retriedFrom: 'task-original-sentry',
          linearIssueId: 'INT-100',
          agentType: 'sentry',
          sentryIssue: {
            organizationSlug: 'intexuraos',
            projectSlug: 'intexuraos-backend',
            issueId: '42',
            issueUrl: 'https://home-dev.example.ts.net:8443/organizations/intexuraos/issues/42/',
            title: 'Controlled fault',
            eventId: 'original-event',
            action: 'created',
            receivedAt: '2026-06-28T12:00:00.000Z',
          },
        });
        await runner.startWorkerAttempt(task, { prompt: 'retry', continueSession: false });
        const config = harness.createWorker.mock.calls[0]?.[0] as { systemPrompt: string };
        expect(config.systemPrompt).toContain('Event ID: original-event');
        expect(config.systemPrompt).toContain('Linear Issue: INT-100');
        expect(config.systemPrompt).toContain('### Verify a prior fix');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('stops activity timeout when worker attempt completes', async () => {
      const task = makeTask();

      await runner.startWorkerAttempt(task, {
        prompt: 'do thing',
        continueSession: false,
      });
      const workerConfig = harness.createWorker.mock.calls[0]?.[0] as
        | { onComplete?: (exitCode: number) => void }
        | undefined;
      if (workerConfig?.onComplete === undefined) {
        throw new Error('createWorker did not receive onComplete');
      }

      workerConfig.onComplete(0);

      expect(harness.ctx.taskExitCodes.get('task-1')).toBe(0);
      expect(harness.ctx.attemptCompletionSignals.has('task-1')).toBe(true);
      expect(harness.activityTimeoutManager.stop).toHaveBeenCalledWith('task-1');
    });

    it('error path: returns ok:false on createWorker failure and logs the failure', async () => {
      const task = makeTask();
      harness.createWorker.mockRejectedValueOnce(new Error('docker exploded'));

      const result = await runner.startWorkerAttempt(task, {
        prompt: 'do thing',
        continueSession: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(Error);
      }
      // The terminal "Worker start failed: ..." log line is appended.
      expect(harness.appendOrchestratorTaskLog).toHaveBeenCalledWith(
        'task-1',
        expect.stringContaining('Worker start failed')
      );
    });

    it('rejects continueSession when no runtimeSessionId is persisted', async () => {
      const task = makeTask();
      // exactOptionalPropertyTypes: assign rather than spread `undefined`.
      delete task.runtimeSessionId;

      const result = await runner.startWorkerAttempt(task, {
        prompt: 'resume',
        continueSession: true,
      });

      expect(result.ok).toBe(false);
      // Did NOT touch isolation when bailed out early.
      expect(harness.pullImage).not.toHaveBeenCalled();
      expect(harness.createWorker).not.toHaveBeenCalled();
    });

    it('bails out with ok:false when the shutdown signal is already aborted (INT-1551 §E.7)', async () => {
      const controller = new AbortController();
      controller.abort();
      harness.ctx.shutdownSignal = controller.signal;

      const task = makeTask();
      const result = await runner.startWorkerAttempt(task, {
        prompt: 'do thing',
        continueSession: false,
      });

      expect(result.ok).toBe(false);
      // Did NOT touch isolation: shutdown short-circuit fires BEFORE any
      // network/docker work begins.
      expect(harness.pullImage).not.toHaveBeenCalled();
      expect(harness.createWorker).not.toHaveBeenCalled();
    });
  });

  describe('handleRuntimeEvents', () => {
    it('routes claude log events through appendChunk', async () => {
      const task = makeTask();
      const events: RuntimeEvent[] = [{ type: 'log', text: 'claude line' }];

      await runner.handleRuntimeEvents(task, events);

      expect(harness.ctx.logForwarder.appendChunk).toHaveBeenCalledWith('task-1', 'claude line');
    });

    it('persists runtimeSessionId on runtime_session_started', async () => {
      const task = makeTask({ runtime: 'codex' });
      const events: RuntimeEvent[] = [{ type: 'runtime_session_started', sessionId: 'sess-xyz' }];

      await runner.handleRuntimeEvents(task, events);

      expect(task.runtimeSessionId).toBe('sess-xyz');
      expect(harness.saveTask).toHaveBeenCalledTimes(1);
    });

    it('records exit code + completion-signal on attempt_completed', async () => {
      const task = makeTask();
      const events: RuntimeEvent[] = [{ type: 'attempt_completed', exitCode: 0 }];

      await runner.handleRuntimeEvents(task, events);

      expect(harness.ctx.taskExitCodes.get('task-1')).toBe(0);
      expect(harness.ctx.attemptCompletionSignals.has('task-1')).toBe(true);
    });

    it('skips appendChunk when log event carries empty text', async () => {
      const task = makeTask();
      const events: RuntimeEvent[] = [{ type: 'log', text: '' }];

      await runner.handleRuntimeEvents(task, events);

      expect(harness.ctx.logForwarder.appendChunk).not.toHaveBeenCalled();
      expect(harness.ctx.logForwarder.appendRawChunk).not.toHaveBeenCalled();
    });

    it('routes codex log events through appendRawChunk (preserving raw json)', async () => {
      const task = makeTask({ runtime: 'codex' });
      const events: RuntimeEvent[] = [{ type: 'log', text: '{"role":"assistant"}' }];

      await runner.handleRuntimeEvents(task, events);

      expect(harness.ctx.logForwarder.appendRawChunk).toHaveBeenCalledWith(
        'task-1',
        '{"role":"assistant"}'
      );
    });

    it('does NOT persist runtimeSessionId on duplicate session_started with same id', async () => {
      const task = makeTask({ runtime: 'codex' });
      task.runtimeSessionId = 'sess-xyz';
      const events: RuntimeEvent[] = [{ type: 'runtime_session_started', sessionId: 'sess-xyz' }];

      await runner.handleRuntimeEvents(task, events);

      // Same id → no save (only logs).
      expect(harness.saveTask).not.toHaveBeenCalled();
      expect(task.runtimeSessionId).toBe('sess-xyz');
    });

    it('does NOT re-record exit code when attempt_completed fires twice for the same task', async () => {
      const task = makeTask();
      // First signal sets the exit code + adds the completion-signal marker.
      await runner.handleRuntimeEvents(task, [{ type: 'attempt_completed', exitCode: 0 }]);
      expect(harness.ctx.taskExitCodes.get('task-1')).toBe(0);

      // Second emission with a different exit code must be ignored — the
      // first signal is the canonical attempt outcome.
      await runner.handleRuntimeEvents(task, [{ type: 'attempt_completed', exitCode: 99 }]);

      expect(harness.ctx.taskExitCodes.get('task-1')).toBe(0);
      expect(harness.ctx.attemptCompletionSignals.has('task-1')).toBe(true);
    });

    it('records claudeError on a hard-error runtime event', async () => {
      const task = makeTask();
      const events: RuntimeEvent[] = [
        {
          type: 'hard_error',
          exitCode: 2,
          errorMessage: 'runtime exploded',
        } as unknown as RuntimeEvent,
      ];

      await runner.handleRuntimeEvents(task, events);

      expect(harness.ctx.claudeErrors.get('task-1')).toBe('runtime exploded');
      expect(harness.ctx.taskExitCodes.get('task-1')).toBe(2);
      expect(harness.ctx.attemptCompletionSignals.has('task-1')).toBe(true);
    });
  });

  describe('runtime helpers', () => {
    it('resolveTaskRuntime falls back to worker-type runtime when task does not pin one', () => {
      const task = makeTask({ workerType: 'sonnet' });
      expect(runner.resolveTaskRuntime(task)).toBe('claude');
    });

    it('getRuntimeDisplayName returns Codex/Claude label', () => {
      expect(runner.getRuntimeDisplayName(makeTask({ runtime: 'codex' }))).toBe('Codex');
      expect(runner.getRuntimeDisplayName(makeTask({ runtime: 'claude' }))).toBe('Claude');
    });
  });
});

// Silence the unused-import warning if `vi` ends up not directly referenced
// (kept for autocomplete and consistency with sibling test files).
void vi;
