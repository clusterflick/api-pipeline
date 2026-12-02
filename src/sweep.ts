import { deriveStage, type StageStatus } from "./derive";
import type { GitHub } from "./github";
import { reduceJobs, reduceRun, reduceRuns, type Job, type Run } from "./runs";
import type { Stage } from "./stages";

/** How many runs are read each sweep: enough for the usual duration. */
const RUNS_PER_SWEEP = 20;
/** How many recent successes the usual duration is the median of. */
const USUAL_OVER = 10;
/** Jobs a page, GitHub's maximum: Retrieve has 32. */
const JOBS_PER_PAGE = 100;

/** What a stage carries from one sweep to the next beyond its status. */
export interface StageMemory {
  /** Run id → whether its guard job found nothing to do. */
  noOps?: Record<string, boolean>;
}

/**
 * Reads one stage and works out its status, from GitHub and what the last
 * sweep held.
 */
export async function sweepStage(
  github: GitHub,
  stage: Stage,
  previous: StageStatus | undefined,
  memory: StageMemory,
  now: number,
): Promise<{
  status: StageStatus;
  memory: StageMemory;
  /** Its newest run's `createdAt`, of any kind: what's judged as caught up. */
  latestRunAt: string | null;
}> {
  const base = `/repos/${stage.repo}/actions`;
  const runs = await github.get(
    `${base}/workflows/${stage.workflow}/runs?per_page=${RUNS_PER_SWEEP}`,
    reduceRuns,
  );

  const noOps = stage.guardJob
    ? await classifyNoOps(github, stage, runs, memory.noOps ?? {})
    : {};
  const didNothing = (run: Run) => noOps[run.id] === true;

  const candidates = runs.filter(
    (run) =>
      !didNothing(run) &&
      !(stage.supersedesInFlight && run.conclusion === "cancelled"),
  );

  // The run list can answer from a stale index, months behind. Measured, only
  // on `status`-filtered queries, which this doesn't make - so this is a guard
  // in case that's luck rather than a rule. A newest run older than the one already held means that, not that the
  // held run went away: keep it, and ask after it by id - finished or not,
  // since a finished run can be re-run.
  let run: Run | null = candidates[0] ?? null;
  let unconfirmed = false;
  const held = previous?.run ?? null;
  if (held && (!run || run.createdAt < held.createdAt)) {
    unconfirmed = true;
    run = await github.get(`${base}/runs/${held.id}`, reduceRun);
  }

  const jobs = run
    ? sameFinishedRun(previous, run)
      ? previous!.jobs.map(({ waitingForRunner, ...job }) => job)
      : await readJobs(github, `${base}/runs/${run.id}/jobs`)
    : [];

  const successes = runs.filter(
    (candidate) => candidate.conclusion === "success" && !didNothing(candidate),
  );
  const listed = successes[0]?.updatedAt ?? null;
  const before = previous?.lastSuccessAt ?? null;
  const lastSuccessAt =
    listed && before ? max(listed, before) : (listed ?? before);
  const latestNoOp = runs.find(didNothing);

  return {
    status: deriveStage(
      stage,
      {
        run,
        jobs,
        lastSuccessAt,
        usualMs: median(
          successes
            .slice(0, USUAL_OVER)
            .map(
              (done) => Date.parse(done.updatedAt) - Date.parse(done.createdAt),
            ),
        ),
        lastNoOpAt: latestNoOp?.updatedAt ?? previous?.lastNoOpAt ?? null,
        unconfirmed,
      },
      now,
    ),
    memory: stage.guardJob ? { noOps } : {},
    latestRunAt: [runs[0]?.createdAt, run?.createdAt]
      .filter((at): at is string => !!at)
      .reduce<string | null>((a, b) => (a && a > b ? a : b), null),
  };
}

/**
 * Whether each finished run's guard job ended it with nothing to do: the guard
 * succeeded and every other job was skipped. Asked once per run, and kept for
 * the runs still listed. A run still going isn't classified yet, so shows as
 * running for the seconds a no-op takes.
 */
async function classifyNoOps(
  github: GitHub,
  stage: Stage,
  runs: Run[],
  known: Record<string, boolean>,
) {
  const noOps: Record<string, boolean> = {};
  for (const run of runs) {
    if (run.status !== "completed") continue;
    if (run.id in known) {
      noOps[run.id] = known[run.id];
      continue;
    }
    const jobs = await readJobs(
      github,
      `/repos/${stage.repo}/actions/runs/${run.id}/jobs`,
    );
    const guard = jobs.find((job) => job.name === stage.guardJob);
    noOps[run.id] =
      guard?.conclusion === "success" &&
      jobs.every((job) => job === guard || job.conclusion === "skipped");
  }
  return noOps;
}

async function readJobs(github: GitHub, path: string): Promise<Job[]> {
  const jobs: Job[] = [];
  for (let page = 1; ; page++) {
    const result = await github.get(
      `${path}?per_page=${JOBS_PER_PAGE}&page=${page}`,
      reduceJobs,
    );
    jobs.push(...result.jobs);
    if (!result.jobs.length || jobs.length >= result.total) return jobs;
  }
}

/** The held run, finished then and finished now: its jobs can't have moved. */
function sameFinishedRun(previous: StageStatus | undefined, run: Run) {
  const held = previous?.run;
  return (
    held !== undefined &&
    held !== null &&
    held.id === run.id &&
    held.attempt === run.attempt &&
    held.status === "completed" &&
    run.status === "completed" &&
    previous!.error === null
  );
}

const max = (a: string, b: string) => (a > b ? a : b);

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}
