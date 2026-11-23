/**
 * Workflow runs and jobs, reduced from GitHub's responses to what the status
 * shows. Field names are camelCase here; the values are GitHub's own.
 */

export interface Run {
  id: number;
  attempt: number;
  /** What started it: `workflow_dispatch`, `repository_dispatch`, `schedule`. */
  event: string;
  /** `queued`, `in_progress`, `completed`, and GitHub's rarer ones. */
  status: string;
  /** Set once completed: `success`, `failure`, `cancelled`, `timed_out`, … */
  conclusion: string | null;
  createdAt: string;
  /** When this attempt started: a re-run moves it on. */
  startedAt: string;
  updatedAt: string;
  url: string;
}

export interface Job {
  name: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  runner: string | null;
  selfHosted: boolean;
  url: string;
}

export interface JobPage {
  total: number;
  jobs: Job[];
}

export function reduceRun(run: any): Run {
  return {
    id: run.id,
    attempt: run.run_attempt,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    createdAt: run.created_at,
    startedAt: run.run_started_at,
    updatedAt: run.updated_at,
    url: run.html_url,
  };
}

export function reduceRuns(body: any): Run[] {
  return body.workflow_runs.map(reduceRun);
}

export function reduceJobs(body: any): JobPage {
  return {
    total: body.total_count,
    jobs: body.jobs.map((job: any): Job => ({
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      createdAt: job.created_at,
      startedAt: job.started_at,
      completedAt: job.completed_at,
      runner: job.runner_name || null,
      selfHosted: (job.labels as string[]).includes("self-hosted"),
      url: job.html_url,
    })),
  };
}

/** A job that has been handed to no runner yet. */
export const isWaiting = (job: Job) =>
  ["queued", "waiting", "pending", "requested"].includes(job.status);

/** Failed in a way that fails the run. Skipped and cancelled jobs don't. */
export const hasFailed = (job: Job) =>
  job.conclusion === "failure" ||
  job.conclusion === "timed_out" ||
  job.conclusion === "startup_failure";
