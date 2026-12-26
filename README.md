<div align="center">
  <a href="https://intexuraos.cloud/" target="_blank">
    <img src="docs/assets/screenshots/dashboard.png" alt="IntexuraOS 4.0 product overview with demo code tasks, Intex Agent, research, calendar, and WhatsApp message digests" width="100%">
  </a>

  <p>
    <a href="https://github.com/pbuchman/intexuraos/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/pbuchman/intexuraos/ci.yml?branch=main&label=CI&style=flat-square&logo=github" alt="Main branch CI workflow status"></a>
    <img src="https://img.shields.io/badge/Coverage_Gate-95%25-success?style=flat-square&logo=codecov" alt="95% coverage gate">
    <img src="https://img.shields.io/badge/TypeScript-Strict-blue?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript Strict">
    <img src="https://img.shields.io/badge/LLM_Access-OpenRouter-purple?style=flat-square" alt="Application LLM access through OpenRouter">
    <img src="https://img.shields.io/badge/Infrastructure-Terraform-623CE4?style=flat-square&logo=terraform&logoColor=white" alt="Terraform">
  </p>
</div>

> **IntexuraOS is a personal agentic operating system for turning thoughts into executed work.**
>
> Send a WhatsApp message, dashboard task, GitHub comment, link, or research question. IntexuraOS routes it to a specialist agent, performs the work through typed service boundaries, verifies the result, and notifies you when there is something to review.
>
> A thought becomes a note. A date becomes a calendar event. A link becomes an enriched bookmark. A question becomes a multi-model research report. A code request can become a reviewable pull request.

**Inspect it without an account:** the image above uses demo content. Follow [Code delivery and evidence](#code-delivery) to see the workflow and a public pull request with a regression test.

**[Why It Is Different](#why-it-is-different)** · **[Agentic Patterns](#agentic-patterns-in-production)** · **[System Flow](#system-flow)** · **[Code Delivery](#code-delivery)** · **[Research Council](#multi-model-research-council)** · **[Engineering Proof](#engineering-proof)** · **[Getting Started](#getting-started)** · **[Documentation](#documentation)**

---

## What's New in v4.0.1

| Feature                              | Description                                                                                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Custom WhatsApp Message Digests**  | Schedule summaries of a private group or direct chat with your own instructions, preview the result, and review past digests delivered through WhatsApp. |
| **WhatsApp Conversation Assistant**  | Ask questions about private chats using a chosen date range, inspect the captured context, and follow streamed responses.                                |
| **Calendar Summary Delivery Status** | See the latest scheduled calendar summary stage, its final WhatsApp delivery status, and the time delivery was confirmed.                                |

See [CHANGELOG.md](CHANGELOG.md) for all release changes.

---

## Why It Is Different

IntexuraOS is not one general assistant with a long tool list. It is a set of narrow agents, each with one domain, wrapped in deterministic software that controls what the model is allowed to do.

| What it is not               | What IntexuraOS does instead                                                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Not one generic chatbot**  | Specialist agents own notes, calendar, research, bookmarks, writing, RAG, notifications, Linear, GitHub, and code execution.                                   |
| **Not just tool calling**    | Tool access is typed, gated, audited, and service-owned; unsupported requests fail clearly instead of being forced through a fallback workflow.                |
| **Not just RAG**             | Retrieval is domain-specific, citation-validated, and connected to user knowledge plus recent WhatsApp/mobile context.                                         |
| **Not just code generation** | Planning can pause for review. A configured worker executes in an isolated container, and completion contracts check the result it reports.                    |
| **Not prompt glue**          | Prompts are semver-versioned, LLM usage is attributed by prompt type, malformed model outputs are repaired or stored for review, and service state is durable. |

The result is closer to a personal operating system than a productivity app: a single front door into many safe, inspectable workflows.

## Agentic Patterns In Production

| Pattern                     | IntexuraOS implementation                                                                                              | What it proves                                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Direct-tool action agent    | [`intex-agent`](docs/services/intex-agent/features.md)                                                                 | WhatsApp text passes intent gates, with explicit confirmation before supported mutations.                |
| Multi-model council         | [`research-agent`](docs/services/research-agent/features.md)                                                           | Selected models answer independently, then synthesis preserves attribution and disagreements.            |
| Citation-grounded RAG       | [`fishing-assistant-service`](docs/services/fishing-assistant-service/features.md)                                     | Knowledge, digest, and raw-message evidence are retrieved, ranked, cited, validated, and repaired.       |
| Writing-state agent         | [`hellscript-agent`](docs/services/hellscript-agent/features.md)                                                       | User utterances become durable buffer events before drafts are generated from personal writing samples.  |
| Extraction-to-action agents | [`calendar-agent`](docs/services/calendar-agent/features.md), [`linear-agent`](docs/services/linear-agent/features.md) | Natural language is parsed into structured data, validated, and either executed or stored for recovery.  |
| Summarization memory        | [`message-digest-service`](docs/services/message-digest-service/features.md)                                           | Scheduled WhatsApp group and direct-chat summaries retain bounded continuity between runs.               |
| Code delivery               | [`code-agent`](docs/services/code-agent/features.md) + [`orchestrator`](docs/services/orchestrator/features.md)        | Planning and execution are separate, with inspectable completion evidence and retry policy.              |
| Execution memory            | [`code-agent`](docs/services/code-agent/features.md)                                                                   | Prior code-task lessons are retrieved and injected into future execution tasks with post-run evaluation. |

## System Flow

```mermaid
flowchart LR
    subgraph Inputs
        WA[WhatsApp text]
        WEB[Web dashboard]
        GH[GitHub events]
        LIN[Linear assignment]
    end

    subgraph "Routing and Agents"
        INTEX[Intex direct-tool gate]
        RES[Research council]
        RAG[Fishing RAG]
        CAL[Calendar extraction]
        BOOK[Bookmark enrichment]
        NOTE[Notes]
        CODE[Code agent]
        WRITE[Hellscript writing]
    end

    subgraph "Execution and State"
        PUBSUB[Pub/Sub workflows]
        FS[Firestore-owned state]
        ORCH[Local orchestrator]
        WORKER[Isolated code worker]
    end

    subgraph Outputs
        EVENT[Calendar event]
        REPORT[Research report]
        ANSWER[Cited answer]
        PR[Pull request]
        DIGEST[WhatsApp notification]
    end

    WA --> INTEX
    WEB --> INTEX
    GH --> CODE
    LIN --> CODE
    INTEX --> RES
    INTEX --> CAL
    INTEX --> BOOK
    INTEX --> NOTE
    INTEX --> CODE
    WEB --> RAG
    WEB --> WRITE
    RES --> PUBSUB
    CAL --> FS
    BOOK --> FS
    NOTE --> FS
    CODE --> ORCH --> WORKER
    PUBSUB --> FS
    FS --> EVENT
    FS --> REPORT
    RAG --> ANSWER
    WORKER --> PR
    PR --> DIGEST
    REPORT --> DIGEST
```

## Direct-Tool Intelligence

You submit tasks while walking, commuting, or thinking of something else. WhatsApp is the mobile interface because it is already on your phone and already open. IntexuraOS turns that text into structured work.

| You say                                            | What happens                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------- |
| _"Fix the Safari login redirect"_                  | After confirmation, a code task starts in planning mode for design review.            |
| _"Research quantum computing with Claude and GPT"_ | After confirmation, a research draft is created for review.                           |
| _"Schedule a sync with engineering Tuesday at 2"_  | Event details are clarified and shown for confirmation before creation.               |
| _"Save a note about the Q4 report"_                | After confirmation, a note is saved with a generated title and searchable metadata.   |
| _"Save this link about TypeScript 5.0"_            | After confirmation, the bookmark is saved, enriched, and summarized through WhatsApp. |

Direct tools cover notes, calendar queries and updates, research drafts, bookmarks, code tasks, configured external saving, and personal preferences. Read-only calendar and preference queries can return immediately; changes require confirmation. Unsupported requests get a clear response.

<a name="flagship-subsystem-self-building-code"></a>

## Code Delivery

On the plan-first path, Intex asks the user to confirm the proposed WhatsApp action before creating the task. The planning task produces a reviewable outcome. The user can then explicitly start implementation from the dashboard. The implementation uses a configured worker and can produce a PR for review. An explicitly selected execution mode and some issue-driven paths do not require a separate plan.

```mermaid
flowchart TB
    START[WhatsApp request] --> CONFIRM[Confirm task creation]
    CONFIRM --> PLAN[Review planning outcome]
    PLAN -->|Start implementation| EXEC[Run on configured worker]
    EXEC --> PR[Open or identify evidence PR]
    PR --> VERIFY[Check completion contract]
    VERIFY -->|Accepted| CHECKS[Inspect PR diff and checks]
    VERIFY -->|Missing evidence| POLICY{Attempts remaining?}
    POLICY -->|Yes| EXEC
    POLICY -->|No| FAILED[Report task failure]
    VERIFY -->|Runtime hard error| FAILED
```

### What the checks prove

- The [completion verifier](workers/orchestrator/src/services/completion-verifier.ts) checks structured output against the task's contract. Review the diff and GitHub checks to evaluate the change.
- When configured and eligible, a separate compliance audit can inspect the execution transcript after task finalization. The audit is supplementary.
- The worker keeps the workspace local. Remote model calls may transmit code context, and compliance can send transcript context. Review provider data handling before running sensitive tasks.

### Inspect a public example

[PR #2558](https://github.com/pbuchman/intexuraos/pull/2558/files) shows a calendar-delivery recovery change with a regression test. Compare the diff with the [PR checks](https://github.com/pbuchman/intexuraos/pull/2558/checks) and the [main CI run](https://github.com/pbuchman/intexuraos/actions/runs/48108468796). The example illustrates what reviewers can inspect in GitHub regardless of how work was submitted.

## Multi-Model Research Council

Research-agent does not ask one model and trust the answer. It sends the same structured research plan to selected models through OpenRouter, stores each result independently, then synthesizes the reports with attribution.

```mermaid
flowchart TB
    Q[Research prompt and context] --> DRAFT[Reviewable research draft]
    DRAFT --> FANOUT[Parallel models via OpenRouter]
    FANOUT --> GEM[Gemini]
    FANOUT --> GPT[GPT]
    FANOUT --> CLAUDE[Claude]
    FANOUT --> SONAR[Perplexity Sonar]
    GEM --> SYN[Synthesis]
    GPT --> SYN
    CLAUDE --> SYN
    SONAR --> SYN
    SYN --> ATTR[Attribution validation]
    ATTR -->|valid| SHARE[Shareable report]
    ATTR -->|invalid| REPAIR[Attribution repair]
    REPAIR --> SHARE
    SHARE --> NOTION[Notion export]
    SHARE --> WA2[WhatsApp delivery]
```

The output is not a blended paragraph. It is a report that keeps source reports available, names which models supported which claims, and surfaces disagreements rather than hiding them.

## Grounded RAG And Memory

The fishing assistant and digest pipelines show the same philosophy in smaller domains: retrieve evidence, structure it, validate output, and keep state inspectable.

```mermaid
flowchart LR
    KB[Knowledge pages] --> CHUNK[Chunk and embed]
    DIGEST[WhatsApp digests] --> EVIDENCE[Evidence pool]
    RAW[Recent raw messages] --> EVIDENCE
    CHUNK --> RETRIEVE[Retrieve and rank]
    EVIDENCE --> RETRIEVE
    RETRIEVE --> PROMPT[Answer prompt with source aliases]
    PROMPT --> JSON[Strict JSON answer]
    JSON --> CITE[Citation validation]
    CITE -->|valid| ANSWER[Stored answer]
    CITE -->|invalid| REPAIR2[Repair prompt]
    REPAIR2 --> CITE
```

## Engineering Proof

The system can only delegate work safely because the engineering discipline is strict.

| Discipline                 | How it is enforced                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **95% coverage gate**      | CI enforces a global 95% threshold for lines, branches, functions, and statements in the configured coverage scope. |
| **Strict TypeScript**      | `noUncheckedIndexedAccess`, exact optional properties, explicit booleans, and typed results.                        |
| **Prompt versioning**      | LLM prompts are `PromptBuilder` objects with semver versions and CI-enforced bump checks.                           |
| **Separated verification** | Agent output is checked against deterministic contracts. Configured transcript audits are separate.                 |
| **Service ownership**      | Apps own their Firestore collections and communicate through typed internal HTTP clients.                           |
| **Infrastructure as code** | Terraform owns persistent infrastructure; no manual cloud console changes.                                          |
| **Usage visibility**       | LLM usage is tracked by model, provider, prompt type, call source, and correlation metadata.                        |
| **CI gates**               | Verification scripts cover package exports, boundaries, env wiring, prompt versions, logging, contracts, and more.  |

### Architecture At A Glance

| Layer              | Technologies                                                                 |
| ------------------ | ---------------------------------------------------------------------------- |
| **Runtime**        | Node.js, TypeScript strict mode                                              |
| **Web**            | React, Vite, TailwindCSS                                                     |
| **Services**       | Fastify apps supervised by PM2                                               |
| **Workers**        | Cloud Functions and VM-hosted orchestrator                                   |
| **Data**           | Firestore, Google Cloud Storage                                              |
| **Messaging**      | Cloud Pub/Sub                                                                |
| **Application AI** | Models accessed through OpenRouter                                           |
| **Integrations**   | WhatsApp Business API, Linear, GitHub, Google Calendar, Notion, Speechmatics |
| **Infrastructure** | Terraform, Docker, PM2, nginx, GitHub Actions                                |

---

<details>
<summary><h2>Version History: v3.x</h2></summary>

### v3.8.0

> See [CHANGELOG.md](CHANGELOG.md) for the complete history.

| Improvement                     | Impact                                                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Intex Agent Unified Actions** | Use one Intex Agent workflow to create code tasks, research drafts, bookmarks, notes, and calendar actions, with legacy action agents folded into one clear path. |
| **Private WhatsApp Workspace**  | Mirror and inspect private WhatsApp conversations with preserved group context, sender/day views, Matrix sync, read-only logs, and reliable continuity.           |

Earlier releases added WhatsApp group digests, centralized LLM pricing, Hellscript writing, Codex runtime support, execution memory, remediation workflows, GitHub PR triage, merge queue automation, and agent-based code task routing.

</details>

---

## Getting Started

### For Users

You need three things: a WhatsApp account, a Google account, and a web browser.

1. **Sign up** through the [web app](https://intexuraos.cloud/) and connect your WhatsApp number with a one-time verification code.
2. **Link your Google account** for calendar access.
3. **Send your first text message** and the system routes it immediately.

The platform provides fallback OpenRouter access, so you can run research and generate bookmarks before configuring your own OpenRouter key. For coding tasks, connect a worker machine. For project tracking, connect Linear. For research exports, connect Notion. Each integration is optional and independent.

### For Developers

Full repository CI runs natively on macOS and Linux with Bash 4.1+ on `PATH`,
Node.js 22+ and the `pnpm@10.29.3` version pinned in `package.json`. On macOS, put
the directory containing a current Bash ahead of `/bin` on `PATH`. CI requires
no Docker or cloud credentials:

```bash
pnpm install --frozen-lockfile
pnpm run ci:tracked
```

The badge above follows only the CI workflow. Check the [separate E2E workflow](https://github.com/pbuchman/intexuraos/actions/workflows/e2e.yml?query=branch%3Amain) for integration tests that use emulators and a mocked agent.

To run the connected application stack, follow the **[Development Setup Guide](docs/setup/05-local-dev-with-gcp-deps.md)**. It covers external services, credentials, isolated process names, and starting Vite separately. Startup can change shared data or send messages.

---

## Documentation

| Document                                                    | Description                                                           |
| ----------------------------------------------------------- | --------------------------------------------------------------------- |
| **[Platform Overview](docs/overview.md)**                   | What IntexuraOS does across agents, services, and workflows.          |
| **[Services Catalog](docs/services/index.md)**              | App services, workers, and packages with technical details.           |
| **[AI Architecture](docs/architecture/ai-architecture.md)** | Provider routing, model roles, prompt validation, and usage tracking. |
| **[Setup Guide](docs/setup/01-gcp-project.md)**             | Step-by-step cloud and environment setup.                             |

<details>
<summary><strong>Core Services</strong></summary>

| Service                                                                                    | What it does                                                                                                |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| **[intex-agent](docs/services/intex-agent/features.md)**                                   | WhatsApp text runtime with direct tools for notes, calendar, research, bookmarks, and code tasks.           |
| **[code-agent](docs/services/code-agent/features.md)**                                     | Autonomous code planning, execution dispatch, GitHub feedback loops, cost controls, and task lifecycle.     |
| **[orchestrator](docs/services/orchestrator/features.md)**                                 | Local isolated coding sessions, worker supervision, completion verification, and status callbacks.          |
| **[research-agent](docs/services/research-agent/features.md)**                             | Multi-model research with draft review, parallel OpenRouter model calls, synthesis, and share/export flows. |
| **[fishing-assistant-service](docs/services/fishing-assistant-service/features.md)**       | User-scoped RAG with citations over fishing knowledge, digests, and recent message evidence.                |
| **[hellscript-agent](docs/services/hellscript-agent/features.md)**                         | Writing assistant with stateful buffers, personal samples, style config, and versioned drafts.              |
| **[calendar-agent](docs/services/calendar-agent/features.md)**                             | Calendar event queries, confirmed creation and updates through Intex, and failed-event recovery.            |
| **[linear-agent](docs/services/linear-agent/features.md)**                                 | Linear sync, issue extraction, assignment-triggered code tasks, and AI-assisted pruning.                    |
| **[bookmarks-agent](docs/services/bookmarks-agent/features.md)**                           | Bookmark CRUD, OpenGraph enrichment, AI summaries, duplicate handling, and WhatsApp delivery.               |
| **[notes-agent](docs/services/notes-agent/features.md)**                                   | User-scoped notes with tags, source tracking, and direct-tool creation.                                     |
| **[web-agent](docs/services/web-agent/features.md)**                                       | Link preview and page-summary extraction for research and bookmark workflows.                               |
| **[message-digest-service](docs/services/message-digest-service/features.md)**             | Configurable WhatsApp group and direct-chat summaries with scheduled delivery and run history.              |
| **[mobile-notifications-service](docs/services/mobile-notifications-service/features.md)** | Android notification capture, search, and structured notification history.                                  |
| **[llm-usage-service](docs/services/llm-usage-service/features.md)**                       | Usage events, provider pricing, prompt-type attribution, and cost visibility.                               |
| **[image-service](docs/services/image-service/features.md)**                               | Research cover image prompt generation, image creation, storage, and thumbnails.                            |
| **[notion-service](docs/services/notion-service/features.md)**                             | Notion connection and research export support.                                                              |
| **[whatsapp-service](docs/services/whatsapp-service/features.md)**                         | WhatsApp messaging, private conversations, captured-context analysis, and delivery events.                  |
| **[web](docs/services/web/features.md)**                                                   | Dashboard, PWA shell, live code logs, integrations, research, tasks, and settings.                          |

</details>

---

<details>
<summary><h2>Deliberate Scope Decisions</h2></summary>

IntexuraOS is designed for individual power users who want depth in one workflow over breadth across many.

- **WhatsApp-only mobile**: no SMS, email, or native push channel.
- **Google Calendar only**: Outlook and Apple Calendar are not connected.
- **Linear for project tracking**: Jira, Asana, and other trackers are not connected.
- **Android for notification capture**: iOS notification forwarding is not supported.
- **English and Polish natively**: other languages may work, but are not explicitly tested.
- **Designed for individual use**: no shared workspaces or team collaboration features.
- **No recurring calendar creation**: calendar event creation handles single instances; Message Digests and calendar lookahead have their own schedules.
- **Two worker machines**: one primary and one fallback coding worker.
- **Optional OpenRouter key**: your own key is validated before storage; platform access supplies a fallback.
- **Plan-first code review**: the planning path pauses before implementation. Explicit execution mode is available when a separate design is not needed.

</details>

---

## About

IntexuraOS is both a working product and an engineering artifact: a distributed system, a personal automation layer, and a production showcase of how to place LLM agents inside typed, testable, inspectable software.

Built by [Piotr Buchman](https://www.linkedin.com/in/piotrbuchman/).

<div align="center">
  <sub>Personal agentic OS. Specialist agents. Local code execution. Multi-model research. One developer.</sub>
</div>
