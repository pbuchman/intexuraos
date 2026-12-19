# IntexuraOS end-to-end system audit

**Baseline:** [`bf57ed5`](https://github.com/pbuchman/intexuraos/tree/bf57ed531aeab906208edd3d9e41614da68079c7), the tip of `origin/development` on 2026-12-19 at 10:25 UTC.

**Status:** Initial scope and acceptance criteria; no audit verdict yet.

## 1. Initial scope and decision criteria

**Decision.** Is the current E2E setup worth its feedback time, and what is the smallest suite that gives decision-quality evidence that IntexuraOS delivers what the user asked for? Start with the existing E2E workflow, then follow inputs to durable state and user-visible outcomes across the system. The unit of coverage is a **journey and outcome**, not a test file or a line of code.

### Journey denominator

Use the following 12 deliberately varied entry/outcome pairs. This is a risk-based sample of product surfaces documented in the [README](../../README.md), not a claim that the product has only 12 features or that these journeys occur equally often.

| # | Entry | Required visible outcome |
| --- | --- | --- |
| J01 | Dashboard starts code work | Task reaches a correctly attributable result; failed or incomplete work is distinguishable |
| J02 | GitHub event or comment requests code work | Correct task lineage and a visible result or recorded reason for no action |
| J03 | Linear assignment requests code work | Accepted assignment becomes one attributable task and visible status |
| J04 | WhatsApp requests a code task | Intent and confirmation lead to one task and usable status |
| J05 | WhatsApp requests a calendar mutation | Clarification or confirmation precedes a visible calendar result |
| J06 | Dashboard requests research | Durable draft/result with attribution, or visible partial failure |
| J07 | WhatsApp requests a note or bookmark | One intentional write and a receipt; rejected intent creates no item |
| J08 | Dashboard starts a writing session | Accepted input and generated output survive reopen |
| J09 | Dashboard asks the fishing assistant | Attributed answer or explicit insufficient-evidence outcome |
| J10 | Scheduled WhatsApp digest | Configured conversation yields a saved result and observed delivery state |
| J11 | Dashboard asks the WhatsApp conversation assistant | Visible streamed result scoped to the selected conversation and time range |
| J12 | Scheduled calendar summary | Stored run and independently observed delivery state are distinguishable |

For every mapped journey, record four checkpoints: **entry, service/async boundary, durable state, visible outcome**. Mark the best verified layer at each checkpoint: real-system end-to-end, controlled system integration, in-process integration, contract/unit, or not located. Mark “not runtime-verified” separately from “no assertion located.” Report results as a fraction of 12 journeys, with a separate breakdown for the four checkpoints and an explicit estimate boundary. For code execution, split **task accepted**, **execution completed**, **deliverable exists**, and **user can see the outcome**; do not infer one from another.

### Test and CI denominators

- **Behavior:** inventory every collected case in [the dedicated suite](../../e2e/tests). Credit a case only for what its assertion would reject. Distinguish persisted business outcomes, read-side visibility, transport, fixture behavior, and diagnostic assertions. Compare overlap with selected lower-layer tests by shared assertions, not similar titles.
- **Faults:** independently check five ordinary scenarios for the highest-risk paths: rejected/invalid request, duplicate delivery, dependency unavailable, retry or partial completion, and delayed/missing result. Measure which scenarios and observations are actually verified. No artificial success or manually inferred production behavior.
- **CI:** use up to the latest 30 runs of `e2e.yml` at audit start; separate PR, push, schedule and dispatch; show counts and dates, exclusions, duration median/p90, and attributable failure stages. Compare same-commit main CI where available. Distinguish declared triggers, observed triggers and whether branch policy actually makes the check required. Do not equate run minutes with invoice cost.
- **Runtime:** prioritize three safe synthetic probes: the existing workflow-equivalent code suite, one non-code production-shaped composition entry point, and one representative test of duplicate or terminal-failure behavior. Record exact baseline, command, dependency substitutions, outcome and wall time; if prerequisites block a probe, report the blockade and evidence instead of substituting a pass. No production calls, deployment, paid models, or private input.

### Decision thresholds (audit criteria, not existing policy)

1. **Keep** a PR smoke test when it rejects a high-impact regression that a cheaper layer cannot see, and asserts both terminal durable state and a corresponding read-side result where relevant.
2. **Move** a case to integration or contract coverage when all discriminating assertions can be preserved there and removing it from the smoke test loses no runtime-wiring evidence. **Remove** only with an identified equivalent or when a diagnostic has no assertion value.
3. **Add first** a safe deterministic check for a release-critical journey that currently has no runtime or cross-boundary evidence for its terminal outcome; demonstrate it fails on a controlled ordinary negative case. Reserve real-provider probes for a separately configured environment.
4. **Gate suitability:** recommend a required gate only after a stable, inexpensive signal is measured. Initial targets: at least 29 conclusive runs in a 30-run comparable PR cohort, no repeated unexplained harness failures, and p90 of at most 5 minutes for the smoke job. These are engineering targets, not a flake-rate estimate or a release promise; an undersized comparable cohort is inconclusive.

## 2. Verified findings

Pending. The final update will keep this initial section intact and report evidence, counterexamples and limitations separately, followed by ordered keep/move/remove/add decisions and verification criteria.
