/**
 * IsolationProvider Interface
 *
 * Defines the contract for isolated worker execution environments.
 * Implementations may use Docker containers, VMs, or other isolation mechanisms.
 */

import { CODE_TASK_WORKER_CAPABILITIES, type CodeTaskWorkerType } from '@intexuraos/code-task-domain';
import type { WorkerRuntime } from '../runtime/types.js';

export interface AnthropicOAuthCredentials {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  subscriptionType: string;
  rateLimitTier: string;
}

export type OAuthState =
  | { status: 'active'; expiresAt: string; expiresInMinutes: number; subscriptionType: string }
  | { status: 'expired'; message: string }
  | { status: 'not_configured'; message: string };

export type WorkerType = CodeTaskWorkerType;

export interface WorkerTypeConfig {
  runtime: WorkerRuntime;
  apiBaseUrl: string;
  apiKeyEnvVar?: 'ANTHROPIC_API_KEY' | 'OPENROUTER_API_KEY';
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'max' | 'xhigh';
  disableExperimentalBetas?: boolean;
  /**
   * Whether this worker tier is expected to emit the full memory-acknowledgment
   * telemetry block. 'required' → missing telemetry triggers retry / terminal-fail
   * (Opus/Sonnet-grade). 'optional' → missing telemetry is logged as a warning
   * but does not block task completion (weaker / cheaper models).
   */
  telemetryExpectation: 'required' | 'optional';
}

export const WORKER_TYPES: Record<WorkerType, WorkerTypeConfig> = {
  auto: {
    runtime: CODE_TASK_WORKER_CAPABILITIES.auto.cliRuntime,
    apiBaseUrl: 'https://api.anthropic.com',
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    telemetryExpectation: 'required',
  },
  opus: {
    runtime: CODE_TASK_WORKER_CAPABILITIES.opus.cliRuntime,
    apiBaseUrl: 'https://api.anthropic.com',
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    model: 'opus',
    effort: 'high',
    telemetryExpectation: 'required',
  },
  sonnet: {
    runtime: CODE_TASK_WORKER_CAPABILITIES.sonnet.cliRuntime,
    apiBaseUrl: 'https://api.anthropic.com',
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    model: 'sonnet',
    telemetryExpectation: 'required',
  },
  codex: {
    runtime: CODE_TASK_WORKER_CAPABILITIES.codex.cliRuntime,
    apiBaseUrl: 'https://api.openai.com',
    telemetryExpectation: 'optional',
  },
  'codex-xhigh': {
    runtime: CODE_TASK_WORKER_CAPABILITIES['codex-xhigh'].cliRuntime,
    apiBaseUrl: 'https://api.openai.com',
    effort: 'xhigh',
    telemetryExpectation: 'optional',
  },
  'openrouter-free': {
    runtime: CODE_TASK_WORKER_CAPABILITIES['openrouter-free'].cliRuntime,
    apiBaseUrl: 'https://openrouter.ai/api',
    apiKeyEnvVar: 'OPENROUTER_API_KEY',
    model: 'google/gemma-4-31b-it:free',
    effort: 'high',
    disableExperimentalBetas: true,
    telemetryExpectation: 'optional',
  },
};

export interface WorkerSecrets {
  ANTHROPIC_API_KEY: string;
  LINEAR_API_KEY: string;
  /** Non-secret private routing target, carried with the worker environment values. */
  ERROR_HUB_HOST: string;
  OPENROUTER_API_KEY: string;
}

export interface WorkerConfig {
  taskId: string;
  worktreePath: string;
  prompt: string;
  systemPrompt: string;
  workerType: WorkerType;
  runtimeOverride?: WorkerRuntime;
  runtimeSessionId?: string;
  secrets: WorkerSecrets;
  requiresErrorHub?: boolean;
  gcpSaKeyPath: string;
  githubAppKeyPath: string;
  resolvedImage?: string;
  continueSession?: boolean;
  onLog?: (chunk: string) => void;
  onComplete?: (exitCode: number) => void;
}

export type WorkerStatus = 'starting' | 'running' | 'completed' | 'failed' | 'timeout';

export interface WorkerHandle {
  taskId: string;
  containerId: string;
  status: WorkerStatus;
  startedAt: Date;
}

export interface ResourceUsage {
  cpuPercent: number;
  memoryUsedMB: number;
  memoryLimitMB: number;
}

export interface ContainerStatsSnapshot {
  cpuTotalUsage: number;
  memoryUsage: number;
  pidsCurrent: number;
}

export interface DiscoveredContainer {
  containerId: string;
  taskId: string;
  state: string;
}

export interface IsolationProvider {
  /**
   * Create and start an isolated worker container.
   * - Creates container with security controls
   * - Mounts worktree at /repo
   * - Mounts secrets at /secrets (including prompt files)
   * - Starts Claude in --print mode (non-interactive)
   */
  createWorker(config: WorkerConfig): Promise<WorkerHandle>;

  /**
   * Forcefully terminate a worker.
   * - Sends SIGTERM, waits 10s
   * - If still running, SIGKILL
   * - Removes container
   */
  destroyWorker(taskId: string): Promise<void>;

  /**
   * Check if worker container is still running.
   */
  isWorkerRunning(taskId: string): Promise<boolean>;

  /**
   * Get all logs from worker container.
   */
  getWorkerLogs(taskId: string): Promise<string>;

  /**
   * Stream logs from worker in real-time.
   */
  streamLogs(taskId: string, onChunk: (chunk: string) => void): Promise<void>;

  /**
   * Wait for worker to complete or timeout.
   * @returns Exit code (0 = success, -1 = timeout, other = failure)
   */
  waitForCompletion(taskId: string, timeoutMs: number): Promise<number>;

  /**
   * Get current resource usage of worker container.
   */
  getResourceUsage(taskId: string): Promise<ResourceUsage>;

  /**
   * Copy a file or directory from the container filesystem to the host.
   * Used to capture forensic evidence before destructive operations (e.g.
   * inactivity-kill). Writes a tar archive to destPath.
   */
  copyOut(taskId: string, srcPath: string, destPath: string): Promise<void>;

  /**
   * Capture a one-shot docker stats snapshot of the container.
   * Returns null when the container no longer exists.
   */
  statsSnapshot(taskId: string): Promise<ContainerStatsSnapshot | null>;

  /**
   * List all running worker containers.
   */
  listWorkers(): Promise<WorkerHandle[]>;

  /**
   * Cleanup persistent per-task session artifacts.
   */
  cleanupTaskSession?(taskId: string): Promise<void>;

  /**
   * Preserve a worker's container for post-mortem debugging instead of
   * destroying it. Returns true when the container was moved into the
   * preserved set, false when no matching worker is tracked.
   */
  preserveWorker?(taskId: string): Promise<boolean>;

  listPreservedWorkers?(): Promise<{ containerId: string; taskId: string; preservedAt: string }[]>;

  /**
   * Check if a running worker environment is available for task resume.
   * May clean up stale references as a side effect.
   */
  isResumeAvailable?(taskId: string): Promise<boolean>;

  listWorkerContainers?(): Promise<DiscoveredContainer[]>;

  /**
   * Count every Docker container owned by the worker namespace for fail-closed
   * drain evidence. Implementations must reject when the backing runtime cannot
   * be queried; callers treat a missing method or rejection as unknown.
   */
  getDrainWorkerContainerCount?(): Promise<number>;

  startPeriodicCleanup?(): void;

  stopPeriodicCleanup?(): void;

  /**
   * Pull the worker image and return the resolved digest reference.
   * Separates the network-bound pull from container creation so each
   * phase can have its own timeout.
   */
  pullImage?(taskId: string, onProgress?: (message: string) => void): Promise<string>;

  getImageInfo?(): {
    configuredRef: string;
    lastResolvedDigest: string | null;
    pullPolicy: string;
    managedAttemptsMode: boolean;
  };

  isHealthy?(): boolean;

  getHealthDetails?(): { docker: boolean; disk: boolean };

  startHealthMonitor?(): void;

  stopHealthMonitor?(): void;
}
