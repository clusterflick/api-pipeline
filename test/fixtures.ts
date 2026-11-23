/**
 * Real GitHub responses, trimmed to the fields the Worker reads, captured on
 * 23 November 2026:
 *
 * - Retrieve's last 20 runs, the newest in progress, and that run's jobs with
 *   two groups already failed and BFI still going.
 * - Retrieve's run of 22 November, which failed on attempt 4 with Create
 *   Release skipped.
 * - Transform's, Match's and the website's last 20 runs, and the jobs of
 *   Transform's newest.
 * - Match's jobs for a run that built a release, and for one whose guard job
 *   found today's release already made.
 *
 * Diff, Cache, Combine and Calendar couldn't be read from where these were
 * captured, so the tests serve them Transform's runs: their own shape is the
 * same API's.
 */
import matchJobsNoOp from "./fixtures/match-jobs-no-op.json";
import matchJobsRelease from "./fixtures/match-jobs-release.json";
import matchRuns from "./fixtures/match-runs.json";
import retrieveJobsAttempt4 from "./fixtures/retrieve-jobs-attempt-4.json";
import retrieveJobsInProgress from "./fixtures/retrieve-jobs-in-progress.json";
import retrieveRuns from "./fixtures/retrieve-runs.json";
import transformJobs from "./fixtures/transform-jobs.json";
import transformRuns from "./fixtures/transform-runs.json";
import websiteRuns from "./fixtures/website-runs.json";
import { reduceJobs, reduceRuns } from "../src/runs";

export const raw = {
  matchJobsNoOp,
  matchJobsRelease,
  matchRuns,
  retrieveJobsAttempt4,
  retrieveJobsInProgress,
  retrieveRuns,
  transformJobs,
  transformRuns,
  websiteRuns,
};

/** A deep copy, for a test to change. */
export const copy = <T>(value: T): T => structuredClone(value);

export const runs = {
  retrieve: reduceRuns(retrieveRuns),
  transform: reduceRuns(transformRuns),
  match: reduceRuns(matchRuns),
  website: reduceRuns(websiteRuns),
};

export const jobs = {
  retrieveInProgress: reduceJobs(retrieveJobsInProgress).jobs,
  retrieveAttempt4: reduceJobs(retrieveJobsAttempt4).jobs,
  transform: reduceJobs(transformJobs).jobs,
  matchNoOp: reduceJobs(matchJobsNoOp).jobs,
  matchRelease: reduceJobs(matchJobsRelease).jobs,
};

/** Just after the fixtures were captured. */
export const NOW = Date.parse("2026-11-23T17:45:00Z");
