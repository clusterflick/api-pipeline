import { hasFailed, isWaiting, type Job, type Run } from "./runs";
import type { Stage } from "./stages";

/**
 * What a stage is doing, said the way a person glancing at the diagram needs
 * it:
 *
 * - `queued`: its run hasn't started. `waitingForRunner` on its jobs says
 *   whether that's a self-hosted runner being busy.
 * - `running`
 * - `succeeded`
 * - `rerun-due`: failed, and its re-run workflow will go again by itself at
 *   `rerunDueAt`. Not a person's problem yet.
 * - `failed`: failed, and nothing will retry it. `attention` says why.
 * - `cancelled`: stopped by a person or a timeout. A superseded website build
 *   is never shown as one.
 * - `unknown`: nothing could be read, or GitHub said something this doesn't
 *   recognise - said rather than guessed.
 */
export type StageState =
  | "queued"
  | "running"
  | "succeeded"
  | "rerun-due"
  | "failed"
  | "cancelled"
  | "unknown";

export interface JobStatus extends Job {
  /** Handed to no runner yet. */
  waitingForRunner: boolean;
}

export interface StageStatus {
  key: string;
  name: string;
  repo: string;
  workflow: string;
  /** The workflow's runs on GitHub. */
  workflowUrl: string;
  next: string[];
  state: StageState;
  /** Why a person is needed, or null when nobody is. */
  attention: string | null;
  /** The run the state describes: the stage's latest that did anything. */
  run: Run | null;
  jobs: JobStatus[];
  /** When an automatic re-run is due, while `state` is `rerun-due`. */
  rerunDueAt: string | null;
  lastSuccessAt: string | null;
  /** No success for `STALE_AFTER_MS`. */
  stale: boolean;
  /** Median start-to-finish of recent successes, re-runs included. */
  usualMs: number | null;
  /** A guarded stage's latest run that found nothing to do. */
  lastNoOpAt: string | null;
  /**
   * GitHub's run list answered with runs older than one already seen - it
   * intermittently serves a stale index - so the run shown is the one held
   * from before, refreshed by id.
   */
  unconfirmed: boolean;
  /** Why this sweep couldn't read the stage; everything else is from before. */
  error: string | null;
  /** When the stage was last read successfully. */
  checkedAt: string | null;
}

/**
 * How long a stage can go without a success before it's flagged. The site's
 * own data status page warns at 36 hours (`STALE_AFTER_HOURS`), and the
 * pipeline publishes several times a day, so this is a day and a half of
 * nothing.
 */
export const STALE_AFTER_MS = 36 * 60 * 60 * 1000;

/**
 * How long after a re-run is due before its not having happened is a person's
 * problem: the re-run workflow has to get a runner, and on ubuntu-latest that
 * is usually seconds.
 */
export const RERUN_GRACE_MS = 15 * 60 * 1000;

export interface StageReading {
  run: Run | null;
  jobs: Job[];
  lastSuccessAt: string | null;
  usualMs: number | null;
  lastNoOpAt: string | null;
  unconfirmed: boolean;
}

export function deriveStage(
  stage: Stage,
  reading: StageReading,
  now: number,
): StageStatus {
  const { run, jobs } = reading;
  const stale =
    reading.lastSuccessAt !== null &&
    now - Date.parse(reading.lastSuccessAt) > STALE_AFTER_MS;

  const { state, attention, rerunDueAt } = run
    ? describeRun(stage, run, jobs, now)
    : {
        state: "unknown" as const,
        attention: "GitHub listed no runs for this workflow",
        rerunDueAt: null,
      };

  return {
    key: stage.key,
    name: stage.name,
    repo: stage.repo,
    workflow: stage.workflow,
    workflowUrl: `https://github.com/${stage.repo}/actions/workflows/${stage.workflow}`,
    next: stage.next,
    state,
    attention:
      attention ??
      (stale
        ? `No successful run since ${reading.lastSuccessAt}`
        : reading.lastSuccessAt === null && state !== "running"
          ? "No successful run among the recent ones"
          : null),
    run,
    jobs: jobs.map((job) => ({ ...job, waitingForRunner: isWaiting(job) })),
    rerunDueAt,
    lastSuccessAt: reading.lastSuccessAt,
    stale,
    usualMs: reading.usualMs,
    lastNoOpAt: reading.lastNoOpAt,
    unconfirmed: reading.unconfirmed,
    error: null,
    checkedAt: new Date(now).toISOString(),
  };
}

const FAILED = ["failure", "timed_out", "startup_failure", "action_required"];

function describeRun(
  stage: Stage,
  run: Run,
  jobs: Job[],
  now: number,
): {
  state: StageState;
  attention: string | null;
  rerunDueAt: string | null;
} {
  const quiet = { attention: null, rerunDueAt: null };

  if (run.status !== "completed") {
    return run.status === "in_progress"
      ? { state: "running", ...quiet }
      : { state: "queued", ...quiet };
  }
  if (run.conclusion === "success") return { state: "succeeded", ...quiet };
  if (run.conclusion === "cancelled") {
    return {
      state: "cancelled",
      attention: "Cancelled",
      rerunDueAt: null,
    };
  }
  if (!run.conclusion || !FAILED.includes(run.conclusion)) {
    return {
      state: "unknown",
      attention: `Finished with a conclusion this doesn't recognise: ${run.conclusion}`,
      rerunDueAt: null,
    };
  }

  const failedJobs = jobs.filter(hasFailed);
  const releaseFailed =
    stage.releaseJob !== undefined &&
    failedJobs.some((job) => job.name === stage.releaseJob);
  if (releaseFailed) {
    return {
      state: "failed",
      attention: `${stage.releaseJob} failed: check for a draft release left behind`,
      rerunDueAt: null,
    };
  }

  const rerun = stage.autoRerun;
  // The re-run workflows act on a conclusion of `failure` alone.
  const willRerun =
    rerun !== undefined &&
    run.conclusion === "failure" &&
    run.attempt < rerun.whileAttemptBelow &&
    !(
      rerun.unlessJobFailed &&
      failedJobs.some((job) => job.name === rerun.unlessJobFailed)
    );

  if (rerun && willRerun) {
    const from = rerun.pauseFromLastFailedJob
      ? lastCompleted(failedJobs)
      : undefined;
    // GitHub won't re-run a run still in progress, so never before it
    // completed, however long ago its failed jobs finished.
    const dueAt = Math.max(
      Date.parse(run.updatedAt),
      (from ?? Date.parse(run.updatedAt)) + rerun.pauseMs,
    );
    if (now <= dueAt + RERUN_GRACE_MS) {
      return {
        state: "rerun-due",
        attention: null,
        rerunDueAt: new Date(dueAt).toISOString(),
      };
    }
    return {
      state: "failed",
      attention: `The automatic re-run was due at ${new Date(dueAt).toISOString()} and hasn't started`,
      rerunDueAt: null,
    };
  }

  const which = failedJobs.length
    ? `: ${failedJobs.map((job) => job.name).join(", ")}`
    : "";
  return {
    state: "failed",
    attention:
      rerun && run.conclusion === "failure"
        ? `Still failing on attempt ${run.attempt}, after its automatic re-run${which}`
        : `Failed${which}`,
    rerunDueAt: null,
  };
}

function lastCompleted(jobs: Job[]) {
  const times = jobs
    .map((job) => job.completedAt)
    .filter((at): at is string => at !== null)
    .map(Date.parse);
  return times.length ? Math.max(...times) : undefined;
}
