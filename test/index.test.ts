import { createScheduledController, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { PipelineStatus } from "../src/pipeline";
import { copy, NOW, raw } from "./fixtures";

const ORIGIN = "https://manage.clusterflick.com";

type RunsBody = typeof raw.retrieveRuns;

/**
 * A fake of GitHub's Actions API over the fixtures. ETags are the body's own
 * text, so an unchanged body answers a conditional request with a 304.
 */
function serveGitHub() {
  const runsByRepo: Record<string, RunsBody> = {
    "data-retrieved": raw.retrieveRuns,
    "data-transformed": raw.transformRuns,
    "data-matched": raw.matchRuns,
    "clusterflick.com": raw.websiteRuns,
  };
  const failing = new Map<string, number>();
  const requests: Request[] = [];

  const jobsFor = (repo: string, id: number) => {
    if (repo === "data-retrieved") {
      return id === 44983135857
        ? raw.retrieveJobsAttempt4
        : raw.retrieveJobsInProgress;
    }
    if (repo === "data-matched") {
      // The fixtures hold jobs for one run of each kind. A run of seconds is
      // a guard that found today's release made; anything longer built one.
      const run = raw.matchRuns.workflow_runs.find((run) => run.id === id)!;
      const seconds =
        (Date.parse(run.updated_at) - Date.parse(run.created_at)) / 1000;
      return seconds < 60 ? raw.matchJobsNoOp : raw.matchJobsRelease;
    }
    return raw.transformJobs;
  };

  const respond = (request: Request, body: unknown) => {
    const text = JSON.stringify(body);
    const etag = `"${text.length}-${[...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 0)}"`;
    if (request.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag } });
    }
    return new Response(text, {
      headers: {
        etag,
        "content-type": "application/json",
        "x-ratelimit-remaining": "4900",
        "x-ratelimit-limit": "5000",
        "x-ratelimit-reset": "1795457269",
      },
    });
  };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const url = new URL(request.url);
    const [, , owner, repo, , kind, ...rest] = url.pathname.split("/");
    if (url.hostname !== "api.github.com" || owner !== "clusterflick") {
      throw new Error(`Unexpected request: ${request.url}`);
    }
    const status = failing.get(repo);
    if (status) return Response.json({ message: "Not Found" }, { status });

    const runs = runsByRepo[repo] ?? raw.transformRuns;
    if (kind === "workflows") return respond(request, runs);
    const id = Number(rest[0]);
    if (rest[1] === "jobs") return respond(request, jobsFor(repo, id));
    // By id, a run is found whether or not the list still shows it.
    const run = [...runs.workflow_runs, ...raw.retrieveRuns.workflow_runs].find(
      (run) => run.id === id,
    );
    return run ? respond(request, run) : Response.json({}, { status: 404 });
  });

  return { runsByRepo, failing, requests };
}

async function sweep(at = NOW) {
  await worker.scheduled(
    createScheduledController({ scheduledTime: at, cron: "*/2 * * * *" }),
    env,
  );
}

async function getStatus(origin: string | null = ORIGIN) {
  const response = await worker.fetch(
    new Request("https://pipeline.clusterflick.com/status", {
      headers: origin ? { origin } : {},
    }),
    env,
  );
  return { response, body: (await response.json()) as PipelineStatus };
}

const stageOf = (body: PipelineStatus, key: string) =>
  body.stages.find((stage) => stage.key === key)!;

let github: ReturnType<typeof serveGitHub>;

beforeEach(() => {
  github = serveGitHub();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("/status", () => {
  it("says so before any sweep has finished", async () => {
    const { response, body } = await getStatus();
    expect(response.status).toBe(503);
    expect(body).toEqual({ error: "No sweep has finished yet" });
  });

  it("answers only /status, and only reads", async () => {
    const elsewhere = await worker.fetch(
      new Request("https://pipeline.clusterflick.com/"),
      env,
    );
    expect(elsewhere.status).toBe(404);
    const post = await worker.fetch(
      new Request("https://pipeline.clusterflick.com/status", {
        method: "POST",
      }),
      env,
    );
    expect(post.status).toBe(405);
  });

  it("lets the manage site read it, and nobody else's page", async () => {
    await sweep();
    const allowed = await getStatus();
    expect(allowed.response.headers.get("access-control-allow-origin")).toBe(
      ORIGIN,
    );
    const local = await getStatus("http://localhost:3000");
    expect(local.response.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:3000",
    );
    const other = await getStatus("https://example.com");
    expect(
      other.response.headers.get("access-control-allow-origin"),
    ).toBeNull();
    expect(other.response.headers.get("cache-control")).toBe(
      "public, max-age=30",
    );
  });
});

describe("a sweep", () => {
  it("describes every stage in pipeline order", async () => {
    await sweep();
    const { body } = await getStatus();

    expect(body.formatVersion).toBe(1);
    expect(body.sweptAt).toBe(new Date(NOW).toISOString());
    expect(body.stages.map((stage) => [stage.key, stage.next])).toEqual([
      ["retrieve", ["transform"]],
      ["transform", ["diff"]],
      ["diff", ["cache"]],
      ["cache", ["combine"]],
      ["combine", ["match", "calendar"]],
      ["match", ["website"]],
      ["calendar", ["website"]],
      ["website", []],
    ]);
    expect(body.rateLimit).toEqual({
      remaining: 4900,
      limit: 5000,
      resetAt: "2026-11-23T18:07:49.000Z",
    });
  });

  it("shows Retrieve running, with its jobs", async () => {
    await sweep();
    const { body } = await getStatus();
    const retrieve = stageOf(body, "retrieve");

    expect(body.state).toBe("running");
    expect(retrieve.state).toBe("running");
    expect(retrieve.run).toMatchObject({
      id: 45211647888,
      attempt: 1,
      event: "workflow_dispatch",
      url: "https://github.com/clusterflick/data-retrieved/actions/runs/45211647888",
    });
    expect(retrieve.jobs).toHaveLength(31);
    expect(retrieve.lastSuccessAt).toBe("2026-11-23T05:23:29Z");
    expect(retrieve.usualMs).toBeGreaterThan(0);
    expect(stageOf(body, "transform").state).toBe("succeeded");
    expect(body.attention).toEqual([]);
  });

  it("passes over Match's no-op runs to the one that built a release", async () => {
    await sweep();
    const match = stageOf((await getStatus()).body, "match");

    expect(match.run?.id).toBe(45120692563);
    expect(match.lastNoOpAt).toBe("2026-11-22T17:35:52Z");
    // Medians of real builds, about half an hour - not the seconds a no-op takes.
    expect(match.usualMs).toBeGreaterThan(20 * 60 * 1000);
    expect(match.jobs.map((job) => job.name)).toContain(
      "Match with Letterboxd",
    );
  });

  it("flags a stage whose dispatch never arrived, and only that one", async () => {
    // Retrieve's afternoon run publishes, and Transform never starts.
    const retrieve = copy(raw.retrieveRuns);
    Object.assign(retrieve.workflow_runs[0], {
      status: "completed",
      conclusion: "success",
      updated_at: "2026-11-23T17:13:01Z",
    });
    github.runsByRepo["data-retrieved"] = retrieve;

    await sweep();
    const { body } = await getStatus();

    expect(body.state).toBe("attention");
    expect(body.attention).toEqual([
      {
        stage: "transform",
        message:
          "Retrieve published at 2026-11-23T17:13:01Z and Transform hasn't started since: its dispatch hasn't arrived",
      },
    ]);
    expect(stageOf(body, "transform")).toMatchObject({
      state: "succeeded",
      waitingOn: { stage: "retrieve", reason: "dispatch", overdue: true },
    });
    expect(stageOf(body, "diff").waitingOn).toMatchObject({
      stage: "transform",
      reason: "upstream",
    });
    expect(stageOf(body, "retrieve").waitingOn).toBeNull();
  });

  it("passes over a website build cancelled by a newer one", async () => {
    const website = copy(raw.websiteRuns);
    website.workflow_runs[0].conclusion = "cancelled";
    github.runsByRepo["clusterflick.com"] = website;

    await sweep();
    const stage = stageOf((await getStatus()).body, "website");
    expect(stage.state).toBe("succeeded");
    expect(stage.run?.id).toBe(website.workflow_runs[1].id);
  });

  it("asks again with ETags, and spends no new requests on what hasn't moved", async () => {
    await sweep();
    const first = github.requests.length;
    await sweep(NOW + 120_000);

    const second = github.requests.slice(first);
    expect(
      second.every((request) => request.headers.has("if-none-match")),
    ).toBe(true);
    // Match's runs are classified once: the second sweep reads only lists and
    // the runs still going.
    expect(second.length).toBeLessThan(first);
  });

  it("keeps the run it held when the run list answers from a stale index", async () => {
    await sweep();
    const stale = copy(raw.retrieveRuns);
    stale.workflow_runs = stale.workflow_runs.slice(3);
    github.runsByRepo["data-retrieved"] = stale;

    await sweep(NOW + 120_000);
    const retrieve = stageOf((await getStatus()).body, "retrieve");
    expect(retrieve.unconfirmed).toBe(true);
    expect(retrieve.run?.id).toBe(45211647888);
    expect(
      github.requests.some((request) =>
        request.url.endsWith("/actions/runs/45211647888"),
      ),
    ).toBe(true);
  });

  it("keeps what it knew of a stage it couldn't read, and says so", async () => {
    await sweep();
    github.failing.set("data-transformed", 404);
    await sweep(NOW + 120_000);
    const { body } = await getStatus();
    const transform = stageOf(body, "transform");

    expect(transform.state).toBe("succeeded");
    expect(transform.error).toMatch(/^GitHub answered 404 for /);
    expect(transform.checkedAt).toBe(new Date(NOW).toISOString());
    expect(body.state).toBe("attention");
    expect(body.attention).toEqual([
      { stage: "transform", message: `Couldn't be read: ${transform.error}` },
    ]);
  });

  it("marks a stage it has never read as unknown", async () => {
    github.failing.set("data-transformed", 404);
    await sweep();
    const transform = stageOf((await getStatus()).body, "transform");
    expect(transform.state).toBe("unknown");
    expect(transform.run).toBeNull();
    expect(transform.checkedAt).toBeNull();
  });
});
