# Orchestrator Completion Verification — Tiered Telemetry

The orchestrator distinguishes missing deliverable evidence from missing telemetry:

- **Blocking (`missingRequired` in the verifier)**: required deliverables, such as a PR URL for a successful execution. Missing fields cannot be accepted as completed; the dispatcher retries if the attempt budget allows, otherwise it fails.
- **Telemetry (`telemetryMissing` in the verifier)**: advisory fields such as memory reporting. A parsed result with only telemetry missing can be accepted with `telemetryAccepted: true` in either tier. A nonzero worker exit takes precedence.

Worker presets still declare a telemetry expectation in [the worker type definitions](../../../workers/orchestrator/src/services/isolation/types.ts). Both tiers use the same telemetry-only acceptance rule in the current completion policy.

## Ordering of completion gates

In `handleTaskCompletion` the gates run in this order:

1. **INT-1455 attempt classifier** (`classifyAttempt` in `task-dispatcher/classify-attempt.ts`) — infra-failed attempts short-circuit to `finalizeAttemptAsInfraFailure` and never reach the verifier.
2. **`verifyCompletion(...)`** — produces a `CompletionVerifierVerdict` with `missingRequired` and `telemetryMissing` already partitioned.
3. A verifier hard error, including a missing final block or fatal exit, ends the task without a completion retry. Parsed verdicts go to [`decideCompletionOutcome`](../../../workers/orchestrator/src/services/task-dispatcher/decide-outcome.ts), which evaluates the exit code and the evidence against the attempt budget.
4. **Dispatcher dispatch on `outcome.kind`** — performs side effects (retry worker, finalize task, log).

## Policy helper

For parsed verdicts, the decision is a pure function. Its [policy tests](../../../workers/orchestrator/src/__tests__/services/task-dispatcher/decide-outcome.test.ts) cover retries, acceptance, and terminal failures.

## Compliance validation

Compliance validation is optional and applies to eligible execution results when a validator is configured. A clean accept from either worker tier can reach it. If the task is accepted with missing optional telemetry (`outcome.telemetryAccepted === true`), this audit is skipped. When eligible, the supplementary audit runs after task finalization. See the [completion pipeline](../../../workers/orchestrator/src/services/task-dispatcher/completion-pipeline.ts).

## Observability note

Tasks accepted with missing telemetry may emit empty/missing `execution_memory_ids_used` etc. in their `TaskResult`. Downstream memory-effectiveness scoring may count these the same way as work completed without using any memories.
