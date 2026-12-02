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
   * can serve a stale index - so the run shown is the one held
   * from before, refreshed by id.
   */
  unconfirmed: boolean;
  /** Why this sweep couldn't read the stage; everything else is from before. */
  error: string | null;
  /** When the stage was last read successfully. */
  checkedAt: string | null;
  /**
   * A newer release upstream that this stage hasn't run since, or null when
   * it's caught up. Every run is judged against the stages before it, not
   * only its own outcome: a dispatch GitHub accepts and then drops leaves
   * every run green, and the only sign is a stage that never started.
   */
  waitingOn: WaitingOn | null;
}

export interface WaitingOn {
  /** The stage before this one that it's waiting on. */
  stage: string;
  /**
   * `dispatch`: `stage` published at `since` and this one hasn't run since,
   * so its dispatch is due or, once `overdue`, didn't arrive.
   * `upstream`: `stage` is itself waiting, so this one will be next once it
   * catches up. Expected, not a problem of this stage's own.
   */
  reason: "dispatch" | "upstream";
  /** When the release it's waiting on was published. */
  since: string;
  /** A dispatch not started `DISPATCH_GRACE_MS` after it was due. */
  overdue: boolean;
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

/**
 * How long after a stage publishes before the next not having started is a
 * person's problem. The dispatch is sent before the publishing run even
 * finishes, so the next run is normally listed by the first sweep after;
 * this leaves room for a slow run list and a busy GitHub.
 */
export const DISPATCH_GRACE_MS = 15 * 60 * 1000;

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
    waitingOn: null,
  };
}

const ACTIVE: StageState[] = ["queued", "running"];

/**
 * Judges each stage against the ones before it, in pipeline order so a stage
 * waiting passes it on to everything after it.
 *
 * A stage is waiting on a dispatch when one before it last succeeded in a run
 * that started after this stage's newest run of any kind was created - no-ops
 * and superseded runs included, since those were dispatched too. Every stage
 * dispatches the next on every success (Match's no-op runs aside, which are
 * never its `run`), so that gap is a dispatch still to arrive.
 *
 * `latestRunAt` is each stage's newest run's `createdAt`. A stage this sweep
 * couldn't read keeps what it held, and isn't judged against: its runs aren't
 * known.
 */
export function deriveWaiting(
  stages: StageStatus[],
  latestRunAt: Record<string, string | null>,
  now: number,
): StageStatus[] {
  const judged = new Map<string, StageStatus>();
  for (const stage of stages) {
    if (stage.error) {
      judged.set(stage.key, stage);
      continue;
    }

    const upstreams = stages
      .filter((before) => before.next.includes(stage.key))
      .map((before) => judged.get(before.key))
      .filter((before): before is StageStatus => !!before && !before.error);
    const candidates: WaitingOn[] = ACTIVE.includes(stage.state)
      ? []
      : upstreams.flatMap((before): WaitingOn[] => {
          if (before.waitingOn) {
            return [
              {
                stage: before.key,
                reason: "upstream",
                since: before.waitingOn.since,
                overdue: false,
              },
            ];
          }
          const ran = latestRunAt[stage.key] ?? null;
          const published = before.state === "succeeded" ? before.run : null;
          if (
            !published ||
            (ran !== null && Date.parse(ran) >= Date.parse(published.startedAt))
          ) {
            return [];
          }
          return [
            {
              stage: before.key,
              reason: "dispatch",
              since: published.updatedAt,
              overdue:
                now - Date.parse(published.updatedAt) > DISPATCH_GRACE_MS,
            },
          ];
        });
    // The one most worth saying: a missed dispatch over one still due, and
    // either over a wait passed down.
    const rank = (wait: WaitingOn) =>
      wait.reason === "dispatch" ? (wait.overdue ? 0 : 1) : 2;
    const waitingOn = candidates.sort((a, b) => rank(a) - rank(b))[0] ?? null;

    const from = waitingOn && judged.get(waitingOn.stage)!;
    judged.set(stage.key, {
      ...stage,
      waitingOn,
      attention:
        stage.attention ??
        (waitingOn?.overdue
          ? `${from!.name} published at ${waitingOn.since} and ${stage.name} hasn't started since: its dispatch hasn't arrived`
          : null),
    });
  }
  return stages.map((stage) => judged.get(stage.key)!);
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
  // Failed only on its check that the next stage started: the release is
  // out, so this stage did its part, and the next one is shown not started.
  if (
    stage.dispatchCheckJob !== undefined &&
    failedJobs.length > 0 &&
    failedJobs.every((job) => job.name === stage.dispatchCheckJob)
  ) {
    return { state: "succeeded", ...quiet };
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
