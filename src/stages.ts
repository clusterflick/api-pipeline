/**
 * The pipeline's stages, in order, with what each one's runs mean.
 *
 * A copy of manage.clusterflick.com's `scripts/lib/workflows.mjs`, which the
 * stability report reads, kept by hand for now: the quirks are the same facts
 * there and here, and a change to one belongs in the other. It adds what only a
 * live view needs - Cache, which the report leaves out; how each stage is
 * triggered onward (`next`), for drawing the graph; and each stage's automatic
 * re-run, so a failure about to be retried isn't shown as needing a person.
 */

export interface AutoRerun {
  /**
   * The re-run workflow acts while `run_attempt` is below this: `< 2` re-runs
   * once, `< 3` twice.
   */
  whileAttemptBelow: number;
  /** How long it waits before re-running. */
  pauseMs: number;
  /**
   * The pause is counted from when the last failed job finished, rather than
   * from when the run completed.
   */
  pauseFromLastFailedJob?: boolean;
  /** A job whose failure the re-run workflow leaves for a person. */
  unlessJobFailed?: string;
}

export interface Stage {
  key: string;
  name: string;
  repo: string;
  workflow: string;
  /** The stages this one dispatches when it publishes. */
  next: string[];
  /** Its re-run-on-failure workflow, if it has one. */
  autoRerun?: AutoRerun;
  /**
   * A first job that ends the run when there's nothing to do, every other job
   * then skipped. Those runs are no-ops, not the stage's latest result.
   */
  guardJob?: string;
  /**
   * `cancel-in-progress` on one concurrency group: a cancelled run was
   * replaced by a newer one, not stopped by anyone.
   */
  supersedesInFlight?: boolean;
  /**
   * The job that publishes the release. Its failure can leave a draft release
   * behind, which a person has to delete.
   */
  releaseJob?: string;
  /**
   * A job after the release that waits for the next stage to start, and fails
   * when it doesn't. A run failing on that alone has published: it's shown as
   * succeeded, and the next stage as waiting on it.
   */
  dispatchCheckJob?: string;
}

/** data-retrieved's rerun-failed-retrieve.yml. */
const RETRIEVE_RERUN: AutoRerun = {
  whileAttemptBelow: 2,
  pauseMs: 10 * 60 * 1000,
  pauseFromLastFailedJob: true,
  unlessJobFailed: "Create Release",
};

/** The rerun-on-failure.yml shared by diff, cache, combine and calendar. */
const RERUN_ON_FAILURE: AutoRerun = { whileAttemptBelow: 3, pauseMs: 0 };

export const STAGES: Stage[] = [
  {
    key: "retrieve",
    name: "Retrieve",
    repo: "clusterflick/data-retrieved",
    workflow: "retrieve.yml",
    next: ["transform"],
    autoRerun: RETRIEVE_RERUN,
    dispatchCheckJob: "Confirm Transform Started",
    releaseJob: "Create Release",
  },
  {
    key: "transform",
    name: "Transform",
    repo: "clusterflick/data-transformed",
    workflow: "transform.yml",
    next: ["diff"],
  },
  {
    key: "diff",
    name: "Diff",
    repo: "clusterflick/data-diffed",
    workflow: "diff.yml",
    next: ["cache"],
    autoRerun: RERUN_ON_FAILURE,
  },
  {
    key: "cache",
    name: "Cache",
    repo: "clusterflick/data-cached",
    workflow: "cache.yml",
    next: ["combine"],
    autoRerun: RERUN_ON_FAILURE,
  },
  {
    key: "combine",
    name: "Combine",
    repo: "clusterflick/data-combined",
    workflow: "combine.yml",
    next: ["match", "calendar"],
    autoRerun: RERUN_ON_FAILURE,
  },
  {
    key: "match",
    name: "Match",
    repo: "clusterflick/data-matched",
    workflow: "match.yml",
    next: ["website"],
    // Dispatched by every data-combined release, but builds one release a day.
    guardJob: "Check if release already created today",
  },
  {
    key: "calendar",
    name: "Calendar",
    repo: "clusterflick/data-calendar",
    workflow: "generate_calendar.yml",
    next: ["website"],
    autoRerun: RERUN_ON_FAILURE,
  },
  {
    key: "website",
    name: "Website",
    repo: "clusterflick/clusterflick.com",
    workflow: "generate_site.yml",
    next: [],
    supersedesInFlight: true,
  },
];
