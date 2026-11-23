import { describe, expect, it } from "vitest";
import {
  deriveStage,
  RERUN_GRACE_MS,
  STALE_AFTER_MS,
  type StageReading,
} from "../src/derive";
import type { Job, Run } from "../src/runs";
import { STAGES } from "../src/stages";
import { copy, jobs, NOW, runs } from "./fixtures";

const stage = (key: string) => STAGES.find((stage) => stage.key === key)!;

const reading = (
  run: Run | null,
  runJobs: Job[],
  extra: Partial<StageReading> = {},
): StageReading => ({
  run,
  jobs: runJobs,
  lastSuccessAt: "2026-11-23T05:23:29Z",
  usualMs: null,
  lastNoOpAt: null,
  unconfirmed: false,
  ...extra,
});

/** Retrieve's in-progress run, as if it had now finished. */
function finishedRetrieve(conclusion: string, updatedAt: string, attempt = 1) {
  const run = {
    ...runs.retrieve[0],
    status: "completed",
    conclusion,
    attempt,
    updatedAt,
  };
  const finished = copy(jobs.retrieveInProgress).map((job) =>
    job.status === "completed"
      ? job
      : {
          ...job,
          status: "completed",
          conclusion: "success",
          completedAt: updatedAt,
        },
  );
  return { run, jobs: finished };
}

describe("a run in progress", () => {
  it("is running, its failed groups left to the re-run", () => {
    const status = deriveStage(
      stage("retrieve"),
      reading(runs.retrieve[0], jobs.retrieveInProgress),
      NOW,
    );
    expect(status.state).toBe("running");
    expect(status.attention).toBeNull();
    expect(
      status.jobs
        .filter((job) => job.conclusion === "failure")
        .map((job) => job.name),
    ).toEqual([
      "Retrieve Sources (Part 1)",
      "Retrieve Remaining Cinemas (Part 3)",
    ]);
    expect(
      status.jobs.find((job) => job.name === "Retrieve BFI"),
    ).toMatchObject({
      status: "in_progress",
      selfHosted: true,
      runner: "self-hosted-optiplex5090-6",
      waitingForRunner: false,
    });
  });

  it("says which jobs are waiting for a runner", () => {
    const waiting = copy(jobs.retrieveInProgress).map((job) =>
      job.name === "Retrieve BFI"
        ? { ...job, status: "queued", startedAt: null, runner: null }
        : job,
    );
    const status = deriveStage(
      stage("retrieve"),
      reading(runs.retrieve[0], waiting),
      NOW,
    );
    expect(
      status.jobs.filter((job) => job.waitingForRunner).map((job) => job.name),
    ).toEqual(["Retrieve BFI"]);
  });

  it("is queued before it starts", () => {
    const run = { ...runs.retrieve[0], status: "queued" };
    expect(deriveStage(stage("retrieve"), reading(run, []), NOW).state).toBe(
      "queued",
    );
  });
});

describe("Retrieve's automatic re-run", () => {
  it("is due ten minutes after the last failed job, once the run is done", () => {
    // The failed groups finished at 16:04:32 and 16:14:31; BFI held the run
    // open until 17:20, so the re-run can go as soon as it completes.
    const { run, jobs: finished } = finishedRetrieve(
      "failure",
      "2026-11-23T17:20:00Z",
    );
    const status = deriveStage(
      stage("retrieve"),
      reading(run, finished),
      Date.parse("2026-11-23T17:21:00Z"),
    );
    expect(status.state).toBe("rerun-due");
    expect(status.rerunDueAt).toBe("2026-11-23T17:20:00.000Z");
    expect(status.attention).toBeNull();
  });

  it("waits out the ten minutes when the run finished soon after", () => {
    const { run, jobs: finished } = finishedRetrieve(
      "failure",
      "2026-11-23T16:15:00Z",
    );
    const status = deriveStage(
      stage("retrieve"),
      reading(run, finished),
      Date.parse("2026-11-23T16:16:00Z"),
    );
    expect(status.rerunDueAt).toBe("2026-11-23T16:24:31.000Z");
  });

  it("needs a person once it is overdue", () => {
    const { run, jobs: finished } = finishedRetrieve(
      "failure",
      "2026-11-23T17:20:00Z",
    );
    const status = deriveStage(
      stage("retrieve"),
      reading(run, finished),
      Date.parse("2026-11-23T17:20:00Z") + RERUN_GRACE_MS + 1000,
    );
    expect(status.state).toBe("failed");
    expect(status.attention).toBe(
      "The automatic re-run was due at 2026-11-23T17:20:00.000Z and hasn't started",
    );
  });

  it("is left for a person on the second attempt", () => {
    const { run, jobs: finished } = finishedRetrieve(
      "failure",
      "2026-11-23T17:20:00Z",
      2,
    );
    const status = deriveStage(stage("retrieve"), reading(run, finished), NOW);
    expect(status.state).toBe("failed");
    expect(status.attention).toBe(
      "Still failing on attempt 2, after its automatic re-run: Retrieve Sources (Part 1), Retrieve Remaining Cinemas (Part 3)",
    );
  });

  it("isn't expected when Create Release failed, which may leave a draft", () => {
    const { run, jobs: finished } = finishedRetrieve(
      "failure",
      "2026-11-23T17:30:00Z",
    );
    finished.push({
      ...finished[0],
      name: "Create Release",
      conclusion: "failure",
      completedAt: "2026-11-23T17:30:00Z",
    });
    const status = deriveStage(stage("retrieve"), reading(run, finished), NOW);
    expect(status.state).toBe("failed");
    expect(status.attention).toBe(
      "Create Release failed: check for a draft release left behind",
    );
  });

  it("isn't expected for a timeout, which the re-run workflow ignores", () => {
    const { run, jobs: finished } = finishedRetrieve(
      "timed_out",
      "2026-11-23T17:20:00Z",
    );
    const status = deriveStage(stage("retrieve"), reading(run, finished), NOW);
    expect(status.state).toBe("failed");
  });

  it("reads the real run that failed four times", () => {
    const run = runs.retrieve.find((run) => run.id === 44983135857)!;
    const status = deriveStage(
      stage("retrieve"),
      reading(run, jobs.retrieveAttempt4),
      NOW,
    );
    expect(status.state).toBe("failed");
    expect(status.attention).toMatch(/^Still failing on attempt 4/);
  });
});

describe("the shared re-run-on-failure workflow", () => {
  const failed = (attempt: number): Run => ({
    ...runs.transform[0],
    conclusion: "failure",
    attempt,
    updatedAt: "2026-11-23T17:40:00Z",
  });

  it("re-runs straight away on the first two attempts", () => {
    const status = deriveStage(stage("diff"), reading(failed(2), []), NOW);
    expect(status.state).toBe("rerun-due");
    expect(status.rerunDueAt).toBe("2026-11-23T17:40:00.000Z");
  });

  it("is left for a person on the third", () => {
    const status = deriveStage(stage("combine"), reading(failed(3), []), NOW);
    expect(status.state).toBe("failed");
    expect(status.attention).toBe(
      "Still failing on attempt 3, after its automatic re-run",
    );
  });
});

describe("a stage with no re-run", () => {
  it("names the jobs that failed", () => {
    const run = { ...runs.transform[0], conclusion: "failure" };
    const failedJobs = copy(jobs.transform).map((job) =>
      job.name === "Transform Chains 2"
        ? { ...job, conclusion: "failure" }
        : job,
    );
    const status = deriveStage(
      stage("transform"),
      reading(run, failedJobs),
      NOW,
    );
    expect(status.state).toBe("failed");
    expect(status.attention).toBe("Failed: Transform Chains 2");
  });
});

describe("what isn't a failure or a success", () => {
  it("flags a cancellation", () => {
    const run = { ...runs.transform[0], conclusion: "cancelled" };
    const status = deriveStage(stage("transform"), reading(run, []), NOW);
    expect(status.state).toBe("cancelled");
    expect(status.attention).toBe("Cancelled");
  });

  it("says so rather than guessing at a conclusion it doesn't know", () => {
    const run = { ...runs.transform[0], conclusion: "neutral" };
    const status = deriveStage(stage("transform"), reading(run, []), NOW);
    expect(status.state).toBe("unknown");
    expect(status.attention).toBe(
      "Finished with a conclusion this doesn't recognise: neutral",
    );
  });

  it("says when there's no run at all", () => {
    const status = deriveStage(stage("transform"), reading(null, []), NOW);
    expect(status.state).toBe("unknown");
    expect(status.attention).toBe("GitHub listed no runs for this workflow");
  });
});

describe("staleness", () => {
  it("flags a stage with no success for a day and a half", () => {
    const lastSuccessAt = new Date(NOW - STALE_AFTER_MS - 60_000).toISOString();
    const status = deriveStage(
      stage("website"),
      reading(runs.website[0], [], { lastSuccessAt }),
      NOW,
    );
    expect(status.state).toBe("succeeded");
    expect(status.stale).toBe(true);
    expect(status.attention).toBe(`No successful run since ${lastSuccessAt}`);
  });

  it("leaves a recent success alone", () => {
    const status = deriveStage(
      stage("website"),
      reading(runs.website[0], []),
      NOW,
    );
    expect(status.stale).toBe(false);
    expect(status.attention).toBeNull();
  });
});
