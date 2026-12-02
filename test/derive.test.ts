import { describe, expect, it } from "vitest";
import {
  deriveStage,
  deriveWaiting,
  DISPATCH_GRACE_MS,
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

  it("counts a run that failed only on confirming Transform started as published", () => {
    const { run, jobs: finished } = finishedRetrieve(
      "failure",
      "2026-11-23T17:30:00Z",
    );
    finished.push({
      ...finished[0],
      name: "Confirm Transform Started",
      conclusion: "failure",
      completedAt: "2026-11-23T17:30:00Z",
    });
    // Every retrieve job passed, so Create Release did too.
    const passed = finished.map((job) =>
      job.name === "Confirm Transform Started"
        ? job
        : { ...job, conclusion: "success" },
    );
    const status = deriveStage(stage("retrieve"), reading(run, passed), NOW);
    expect(status.state).toBe("succeeded");
    expect(status.attention).toBeNull();
    expect(status.rerunDueAt).toBeNull();
  });

  it("still fails when other jobs failed alongside the confirmation", () => {
    const { run, jobs: finished } = finishedRetrieve(
      "failure",
      "2026-11-23T17:30:00Z",
    );
    finished.push({
      ...finished[0],
      name: "Confirm Transform Started",
      conclusion: "failure",
      completedAt: "2026-11-23T17:30:00Z",
    });
    const status = deriveStage(stage("retrieve"), reading(run, finished), NOW);
    expect(status.state).not.toBe("succeeded");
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

describe("a stage behind the one before it", () => {
  // 2 December 2026: Retrieve published at 17:13, GitHub accepted its
  // dispatch to Transform and then dropped it, and every run stayed green.
  const PUBLISHED = "2026-12-02T17:13:01Z";
  const run = (
    createdAt: string,
    updatedAt: string,
    extra: Partial<Run> = {},
  ) => ({
    ...runs.transform[0],
    status: "completed",
    conclusion: "success",
    createdAt,
    startedAt: createdAt,
    updatedAt,
    ...extra,
  });
  // Each stage's latest run, the morning's run all the way down.
  const morning: Record<string, Run> = {
    retrieve: run("2026-12-02T16:00:47Z", PUBLISHED),
    transform: run("2026-12-02T05:09:13Z", "2026-12-02T05:23:36Z"),
    diff: run("2026-12-02T05:23:40Z", "2026-12-02T05:25:06Z"),
    cache: run("2026-12-02T05:25:10Z", "2026-12-02T05:33:15Z"),
    combine: run("2026-12-02T05:33:20Z", "2026-12-02T05:35:34Z"),
    match: run("2026-12-02T05:35:40Z", "2026-12-02T06:05:41Z"),
    calendar: run("2026-12-02T05:35:40Z", "2026-12-02T05:36:55Z"),
    website: run("2026-12-02T06:05:45Z", "2026-12-02T06:12:00Z"),
  };

  function judge(
    now: number,
    latest: Record<string, Run> = morning,
    latestRunAt: Record<string, string> = {},
  ) {
    const statuses = deriveWaiting(
      STAGES.map((each) =>
        deriveStage(
          each,
          reading(latest[each.key], [], {
            lastSuccessAt: latest[each.key].updatedAt,
          }),
          now,
        ),
      ),
      Object.fromEntries(
        STAGES.map((each) => [
          each.key,
          latestRunAt[each.key] ?? latest[each.key].createdAt,
        ]),
      ),
      now,
    );
    return Object.fromEntries(statuses.map((each) => [each.key, each]));
  }

  // Before Retrieve's afternoon run: everything caught up with the morning's.
  const midday = {
    ...morning,
    retrieve: run("2026-12-02T04:00:48Z", "2026-12-02T05:09:10Z"),
  };

  const after = (ms: number) => Date.parse(PUBLISHED) + ms;

  it("is due while the dispatch has time to arrive", () => {
    const stages = judge(after(5 * 60 * 1000));
    expect(stages.retrieve.waitingOn).toBeNull();
    expect(stages.transform.waitingOn).toEqual({
      stage: "retrieve",
      reason: "dispatch",
      since: PUBLISHED,
      overdue: false,
    });
    expect(stages.transform.attention).toBeNull();
  });

  it("needs a person once the dispatch is overdue", () => {
    const stages = judge(after(DISPATCH_GRACE_MS + 60_000));
    expect(stages.transform.waitingOn).toMatchObject({ overdue: true });
    expect(stages.transform.attention).toBe(
      `Retrieve published at ${PUBLISHED} and Transform hasn't started since: its dispatch hasn't arrived`,
    );
  });

  it("passes the wait on down the pipeline, without blaming those stages", () => {
    const stages = judge(after(DISPATCH_GRACE_MS + 60_000));
    for (const key of ["diff", "cache", "combine", "match", "calendar"]) {
      expect(stages[key].waitingOn).toMatchObject({
        reason: "upstream",
        since: PUBLISHED,
        overdue: false,
      });
      expect(stages[key].attention).toBeNull();
    }
    expect(stages.diff.waitingOn!.stage).toBe("transform");
    expect(stages.website.waitingOn!.stage).toBe("match");
  });

  it("is caught up once the next run is created", () => {
    const stages = judge(after(DISPATCH_GRACE_MS + 60_000), {
      ...morning,
      transform: run("2026-12-02T17:13:05Z", "2026-12-02T17:13:05Z", {
        status: "in_progress",
        conclusion: null,
      }),
    });
    expect(Object.values(stages).map((each) => each.waitingOn)).toEqual(
      STAGES.map(() => null),
    );
  });

  it("counts a run its status passes over, such as Match's no-ops", () => {
    const stages = judge(
      Date.parse("2026-12-02T12:00:00Z"),
      {
        ...midday,
        combine: run("2026-12-02T11:00:00Z", "2026-12-02T11:05:00Z"),
      },
      { match: "2026-12-02T11:05:00Z" },
    );
    expect(stages.match.waitingOn).toBeNull();
    // Calendar's last run is still the morning's.
    expect(stages.calendar.waitingOn).toMatchObject({
      stage: "combine",
      reason: "dispatch",
      overdue: true,
    });
  });

  it("says the missed dispatch over a wait passed down", () => {
    const stages = judge(
      Date.parse("2026-12-02T12:00:00Z"),
      {
        ...midday,
        combine: run("2026-12-02T11:00:00Z", "2026-12-02T11:05:00Z"),
        match: run("2026-12-02T11:05:00Z", "2026-12-02T11:35:00Z"),
      },
      { match: "2026-12-02T11:05:00Z" },
    );
    // Match published at 11:35 and the website hasn't run since 06:05, while
    // Calendar, still on the morning's run, passes down a wait of its own.
    expect(stages.calendar.waitingOn).toMatchObject({ reason: "dispatch" });
    expect(stages.website.waitingOn).toMatchObject({
      stage: "match",
      reason: "dispatch",
      overdue: true,
    });
  });

  it("waits on a Retrieve that failed only on confirming Transform started", () => {
    const now = after(DISPATCH_GRACE_MS + 60_000);
    const retrieve = deriveStage(
      stage("retrieve"),
      reading(
        run("2026-12-02T16:00:47Z", PUBLISHED, { conclusion: "failure" }),
        [
          {
            ...jobs.transform[0],
            name: "Create Release",
            conclusion: "success",
          },
          {
            ...jobs.transform[0],
            name: "Confirm Transform Started",
            conclusion: "failure",
          },
        ],
        { lastSuccessAt: PUBLISHED },
      ),
      now,
    );
    const [, transform] = deriveWaiting(
      [
        retrieve,
        deriveStage(
          stage("transform"),
          reading(morning.transform, [], {
            lastSuccessAt: morning.transform.updatedAt,
          }),
          now,
        ),
      ],
      { transform: morning.transform.createdAt },
      now,
    );
    expect(retrieve.state).toBe("succeeded");
    expect(transform.waitingOn).toMatchObject({
      stage: "retrieve",
      reason: "dispatch",
      overdue: true,
    });
  });

  it("expects nothing of a stage whose upstream didn't succeed", () => {
    const stages = judge(after(DISPATCH_GRACE_MS + 60_000), {
      ...morning,
      retrieve: run("2026-12-02T16:00:47Z", PUBLISHED, {
        conclusion: "failure",
        attempt: 2,
      }),
    });
    expect(stages.transform.waitingOn).toBeNull();
  });

  it("doesn't pass a wait on to a stage already running", () => {
    const stages = judge(after(DISPATCH_GRACE_MS + 60_000), {
      ...morning,
      diff: run("2026-12-02T05:23:40Z", "2026-12-02T05:25:06Z", {
        status: "in_progress",
        conclusion: null,
      }),
    });
    expect(stages.diff.waitingOn).toBeNull();
  });

  it("leaves a stage it couldn't read as it was, and judges nothing by it", () => {
    const now = after(DISPATCH_GRACE_MS + 60_000);
    const statuses = STAGES.map((each) =>
      deriveStage(each, reading(morning[each.key], []), now),
    );
    statuses[1] = { ...statuses[1], error: "GitHub answered 502" };
    const judged = deriveWaiting(
      statuses,
      Object.fromEntries(
        STAGES.map((each) => [each.key, morning[each.key].createdAt]),
      ),
      now,
    );
    expect(judged[1]).toBe(statuses[1]);
    expect(judged[2].waitingOn).toBeNull();
  });
});
