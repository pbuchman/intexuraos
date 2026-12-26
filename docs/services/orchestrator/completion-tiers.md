# Orchestrator completion verification

All worker types follow the same completion policy. An otherwise valid result can complete with missing memory telemetry.

## Completion checks

1. The dispatcher calls `classifyAttempt` before verification. An infrastructure failure goes directly to `finalizeAttemptAsInfraFailure`.
2. `verifyCompletion` parses the agent's final block. A missing final block or exit code 137 or 139 ends the task without a completion retry. For a parsed block, the verifier separates missing deliverables (`missingRequired`) from missing memory telemetry (`telemetryMissing`).
3. [`decideCompletionOutcome`](../../../workers/orchestrator/src/services/task-dispatcher/decide-outcome.ts) evaluates the verdict, exit code and remaining attempts. Fatal exit fields and nonzero exit codes take precedence over a successful verdict.
4. The [completion pipeline](../../../workers/orchestrator/src/services/task-dispatcher/completion-pipeline.ts) applies the decision. An execution or Sentry agent that explicitly reports a failed outcome still fails the task.

## Missing fields

| Missing information | Outcome |
| --- | --- |
| Required deliverables, such as a PR or summary | Retry while attempts remain, then fail. Include any missing telemetry fields in the list of missing fields. |
| Only memory telemetry, with parsed agent data | Accept with a warning. Record the missing fields in `verificationHistory[n].telemetryMissingFields` and set `telemetryAccepted` to `true`. |
| No fields missing and verification passed with parsed agent data | Accept with `telemetryAccepted` false in the decision. The history flag may be absent. |

See the [policy tests](../../../workers/orchestrator/src/__tests__/services/task-dispatcher/decide-outcome.test.ts) for examples of acceptance, retries and terminal failures.

## Compliance and reporting

When configured, the dispatcher checks compliance for accepted execution tasks with complete telemetry. It skips that check for execution tasks accepted with incomplete telemetry because missing reporting can produce false failures.

An empty `execution_memory_ids_used` in the task result can mean that the worker skipped reporting or rejected all memories. Check the verification history before interpreting memory usage.
