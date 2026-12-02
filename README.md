# api-pipeline

> **[Clusterflick](https://clusterflick.com)** is the most complete guide to
> film in London: every listing from 500+ venues, from multiplexes to pub back
> rooms, in one search. Free and open source.
>
> This repository is the Cloudflare Worker behind the live pipeline view on
> manage.clusterflick.com: where the data is in the pipeline right now, and
> whether anything needs a person. See the
> [Clusterflick organisation](https://github.com/clusterflick) for how the
> pieces fit together.

Every two minutes it reads each stage's latest GitHub Actions run, works out
what the stage is doing, and keeps the result. `GET /status` hands it over as
one JSON document, so the manage site draws the whole pipeline from one
request.

It's at `https://pipeline.clusterflick.com/status`.

## The stages

```
retrieve → transform → diff → cache → combine ┬→ match ────┬→ website
                                              └→ calendar ─┘
```

Each is a workflow in its own repository, triggered by the one before it
(`src/stages.ts`). A stage shows its latest run however it was started: a
transform run by hand is as worth following as one Retrieve dispatched, so
runs aren't tied to the run upstream of them.

`src/stages.ts` copies manage.clusterflick.com's `scripts/lib/workflows.mjs`,
by hand for now, and adds what only a live view needs: Cache, each stage's
`next`, and its automatic re-run. The quirks are the same facts in both:

- **Match** is dispatched by every data-combined release but builds one
  release a day. When its guard job finds today's release already made, every
  other job is skipped, so those runs are no-ops: passed over for the latest
  run that built one, and shown as `lastNoOpAt`. Each finished run is
  classified once, from its jobs.
- **Website** cancels a build in flight when newer data arrives. Those
  cancellations are the newer build superseding it, so they're passed over
  rather than shown as cancelled.
- **The run list can answer from a stale index**, months behind, with nothing
  in the response to say so. manage.clusterflick.com measured it on
  `status`-filtered queries (5 of 40 stale) and never on unfiltered ones (0 of
  40), so the sweep asks unfiltered. In case that's luck rather than a rule, a
  newest run older than one already seen keeps the held run, refreshed by id,
  and marks the stage `unconfirmed`.

## What a stage's state means

| `state`     | Means                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------ |
| `queued`    | Its run hasn't started. Jobs with `waitingForRunner` say whether it's a runner it lacks.   |
| `running`   | Going. Its failed jobs so far are in `jobs`, and are its re-run's to deal with.            |
| `succeeded` | Its latest run did.                                                                        |
| `rerun-due` | Failed, and its re-run workflow will go again by itself at `rerunDueAt`.                   |
| `failed`    | Failed, and nothing will retry it.                                                         |
| `cancelled` | Stopped by a person or a timeout.                                                          |
| `unknown`   | Nothing could be read, or GitHub said something this doesn't recognise. Said, not guessed. |

`attention` is the reason a person is needed, or `null`. It's set for every
`failed`, `cancelled` and `unknown`, and for a stage with no success in 36
hours (`stale`), the same line the site's data status page warns at. The
status's own `attention` lists them all, and its `state` is `attention`,
`running` or `idle`.

The re-runs are the workflows' own rules, read from them:

- **Retrieve** (`rerun-failed-retrieve.yml`) re-runs once, ten minutes after
  its last failed job finished, and never before the run has completed - BFI
  holds it open for over an hour. A timeout isn't re-run, and nor is a failed
  Create Release, which can leave a draft release behind: that one says so.
- **Diff, Cache, Combine and Calendar** (`rerun-on-failure.yml`) re-run
  straight away, up to attempt 3.
- **Transform, Match and Website** have none.

A re-run more than 15 minutes overdue is reported as not having happened,
rather than due forever.

## A stage waiting on the one before it

A stage's own runs can all be green while it's behind: on 2 December 2026
GitHub accepted Retrieve's dispatch to Transform during an Actions incident,
and never started the run. So each stage is also judged against the stages
before it (`waitingOn`, worked out in pipeline order):

- **`dispatch`**: a stage before it last succeeded in a run that started after
  this stage's newest run was created. Every stage dispatches the next on
  every success, so that's a dispatch still to arrive. Its newest run means any
  kind - Match's no-ops and the website's superseded builds count, since they
  were dispatched too - and an attempt's start counts, so a re-run that
  publishes is waited on from when it began. Once it's 15 minutes since the
  stage before it published, it's `overdue`, and `attention` says the dispatch
  hasn't arrived.
- **`upstream`**: a stage before it is itself waiting, so this one will be next
  once that catches up. Expected, so never `attention`.

A stage queued or running isn't waiting, and a stage this sweep couldn't read
isn't judged, nor judged by. Any stage waiting makes the status's `state`
`running` rather than `idle`.

Retrieve also checks for itself: its `Confirm Transform Started` job, after
Create Release, waits up to 15 minutes for a Transform run and fails the run
without one (`dispatchCheckJob`). A run failing on that alone has published,
so it's shown as `succeeded`, not re-run, and Transform as waiting on it - the
dashboard and the red run say the same thing.

## A stage it couldn't read

GitHub's Actions API answers slow requests with a 500 or 502 after about ten
seconds - on Transform's jobs, about half of requests for a while on 23
November 2026, whatever the page size - so each request gets three attempts.
A stage still unread keeps what the last sweep knew, with `error` saying why
and `checkedAt` when it was last read: a hiccup doesn't empty the diagram, and
old news isn't passed off as new. A stage never read is `unknown`.

## What it costs

Responses are reduced to what the status needs and kept with their ETags, so
asking again for something unchanged gets a 304, which GitHub doesn't count
against the rate limit. An idle sweep is eight run lists, nearly all 304s; a
stage running adds a request for its jobs. The first sweep also classifies
Match's last 20 runs, about 20 requests, once. That's a few hundred requests
an hour against a token's 5,000, so the two minutes could come down to one.
The status carries GitHub's last `rateLimit`, to keep an eye on it.

Nothing is stored that isn't shown: cached responses no sweep asked for are
dropped at the end of each one.

## The status

```jsonc
{
  "formatVersion": 1,
  "sweptAt": "2026-11-23T17:44:00.000Z",
  "state": "running",
  "attention": [],
  "rateLimit": { "remaining": 4860, "limit": 5000, "resetAt": "…" },
  "stages": [
    {
      "key": "retrieve",
      "name": "Retrieve",
      "repo": "clusterflick/data-retrieved",
      "workflow": "retrieve.yml",
      "workflowUrl": "https://github.com/clusterflick/data-retrieved/actions/workflows/retrieve.yml",
      "next": ["transform"],
      "state": "running",
      "attention": null,
      "run": {
        "id": 45211647888,
        "attempt": 1,
        "event": "workflow_dispatch",
        "status": "in_progress",
        "conclusion": null,
        "createdAt": "2026-11-23T16:00:53Z",
        "startedAt": "…",
        "updatedAt": "…",
        "url": "https://github.com/clusterflick/data-retrieved/actions/runs/45211647888",
      },
      "jobs": [
        {
          "name": "Retrieve BFI",
          "status": "in_progress",
          "conclusion": null,
          "createdAt": "…",
          "startedAt": "…",
          "completedAt": null,
          "runner": "self-hosted-optiplex5090-6",
          "selfHosted": true,
          "waitingForRunner": false,
          "url": "…",
        },
      ],
      "rerunDueAt": null,
      "lastSuccessAt": "2026-11-23T05:23:29Z",
      "stale": false,
      "usualMs": 4872000,
      "lastNoOpAt": null,
      "unconfirmed": false,
      "error": null,
      "checkedAt": "2026-11-23T17:44:00.000Z",
      "waitingOn": null,
    },
  ],
}
```

`usualMs` is the median start-to-finish of the stage's last ten successes,
re-runs included, so "40 minutes in, usually 25" needs nothing else. Elapsed
time is left to the reader, from `run.createdAt` and its own clock, so it
doesn't stop at the sweep.

`formatVersion` goes up when a field is removed, renamed or changes meaning;
a new field doesn't raise it. Responses are cached for 30 seconds, and only
the origins in `ALLOWED_ORIGINS` (`wrangler.jsonc`) can read it from a page.
Every repository it reads is public, so nothing in it is secret.

## Working on it

```bash
npm install
npm test          # Vitest in the Workers runtime
npm run lint      # tsc over the Worker and the tests
npm run dev       # http://localhost:8791
```

`npm test` runs against a fake of GitHub's Actions API serving real responses,
trimmed, captured on 23 November 2026 (`test/fixtures`), with a token made up
for the tests; its bindings are pinned in `vitest.config.ts`, so nothing in
`.dev.vars` reaches it.

`npx wrangler dev --test-scheduled` and a request to
`/__scheduled?cron=*/2+*+*+*+*` runs a sweep locally against GitHub; then
`/status` shows it. Copy `.dev.vars.example` to `.dev.vars` with a token
first.

## Deployment

`.github/workflows/deploy.yml` lints and tests every push and pull request,
and deploys on pushes to `main`. The token is a secret stored on the Worker:
it persists across deploys and never goes in the repo or CI.

`pipeline.clusterflick.com` is a custom domain (`wrangler.jsonc`'s `routes`):
Cloudflare makes its DNS record and certificate on the first deploy.

### The token

A fine-grained personal access token, resource owner `clusterflick`, for only
the eight repositories in `src/stages.ts`, with **Actions: Read-only** (and
the Metadata read GitHub adds to every token) and nothing else. Every one of
those repositories is public, so the token buys rate limit rather than access:
5,000 requests an hour against 60.

### First deploy

As the other Workers': CI can't create a Worker whose `wrangler.jsonc`
requires a secret, and `wrangler secret put` only works on one that exists.
So the first deploy is from a machine with the token, creating the Worker and
its secret together, from a file holding only the secret:

```sh
grep "^GITHUB_TOKEN=" .dev.vars > /tmp/pipeline.env
npx wrangler deploy --secrets-file /tmp/pipeline.env
rm /tmp/pipeline.env
```

The first sweep runs at the next even minute; until then `/status` answers 503. CI deploys with the repository secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, as the other Workers do, from the `production`
environment.

The token expires on the date it was given. A sweep with an expired token
gets 401s, and every stage reports it as an error, so it shows on the
diagram rather than going quiet. To replace it:

```sh
npx wrangler secret put GITHUB_TOKEN
```
