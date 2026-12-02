import { DurableObject } from "cloudflare:workers";
import { deriveWaiting, type StageStatus } from "./derive";
import { GitHub, type RateLimit, type ResponseCache } from "./github";
import { STAGES, type Stage } from "./stages";
import { sweepStage, type StageMemory } from "./sweep";

/**
 * Raised when a change would break a reader built against the old shape: a
 * field removed, renamed or changed in meaning. A new field doesn't.
 */
export const FORMAT_VERSION = 1;

export interface PipelineStatus {
  formatVersion: number;
  /** When the sweep this describes finished. */
  sweptAt: string;
  /**
   * `attention` when any stage needs a person, `running` while any stage is
   * going, due a re-run or waiting on the stage before it, otherwise `idle`.
   */
  state: "attention" | "running" | "idle";
  /** Every stage's reason for needing a person, in pipeline order. */
  attention: { stage: string; message: string }[];
  rateLimit: RateLimit | null;
  stages: StageStatus[];
}

const STATUS = "status";
const MEMORY = "memory";
const ETAG = "etag:";

/**
 * The pipeline's state: one object, written by the sweep and read by /status,
 * so a reader only ever sees a whole sweep.
 */
export class PipelineState extends DurableObject<Env> {
  private sweeping: Promise<PipelineStatus> | null = null;

  /**
   * Reads every stage and keeps the result. A sweep already going is joined
   * rather than started again: the cron can fire while a slow one is waiting
   * on GitHub.
   */
  sweep(now = Date.now()): Promise<PipelineStatus> {
    this.sweeping ??= this.run(now).finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  async status(): Promise<PipelineStatus | null> {
    return (await this.ctx.storage.get<PipelineStatus>(STATUS)) ?? null;
  }

  private async run(now: number) {
    const storage = this.ctx.storage;
    const previous = await storage.get<PipelineStatus>(STATUS);
    const memory =
      (await storage.get<Record<string, StageMemory>>(MEMORY)) ?? {};

    // What this sweep asked for. Anything else in the cache belongs to a run
    // no longer shown, and is dropped at the end.
    const touched = new Set<string>();
    const cache: ResponseCache = {
      get: (url) => {
        touched.add(url);
        return storage.get(ETAG + url);
      },
      put: (url, entry) => {
        touched.add(url);
        return storage.put(ETAG + url, entry);
      },
    };
    const github = new GitHub(this.env.GITHUB_TOKEN, cache);

    const results = await Promise.all(
      STAGES.map(async (stage) => {
        const before = previous?.stages.find((held) => held.key === stage.key);
        try {
          return await sweepStage(
            github,
            stage,
            before,
            memory[stage.key] ?? {},
            now,
          );
        } catch (error) {
          console.error(`Couldn't read ${stage.key}:`, error);
          return {
            status: unreadable(stage, before, error),
            memory: memory[stage.key] ?? {},
            latestRunAt: null,
          };
        }
      }),
    );

    const stages = deriveWaiting(
      results.map((result) => result.status),
      Object.fromEntries(
        STAGES.map((stage, index) => [stage.key, results[index].latestRunAt]),
      ),
      now,
    );
    const status: PipelineStatus = {
      formatVersion: FORMAT_VERSION,
      sweptAt: new Date(now).toISOString(),
      state: overall(stages),
      attention: stages.flatMap((stage) => {
        const message = stage.error
          ? `Couldn't be read: ${stage.error}`
          : stage.attention;
        return message ? [{ stage: stage.key, message }] : [];
      }),
      rateLimit: github.rateLimit,
      stages,
    };

    await storage.put({
      [STATUS]: status,
      [MEMORY]: Object.fromEntries(
        STAGES.map((stage, index) => [stage.key, results[index].memory]),
      ),
    });
    const cached = await storage.list({ prefix: ETAG });
    const stale = [...cached.keys()].filter(
      (key) => !touched.has(key.slice(ETAG.length)),
    );
    // `delete` takes at most 128 keys at a time.
    for (let i = 0; i < stale.length; i += 128) {
      await storage.delete(stale.slice(i, i + 128));
    }
    return status;
  }
}

/**
 * A stage this sweep couldn't read: what was known before, with the reason.
 * Kept rather than blanked, so a GitHub hiccup doesn't empty the diagram, and
 * said, so the diagram doesn't pass old news off as new.
 */
function unreadable(
  stage: Stage,
  before: StageStatus | undefined,
  error: unknown,
): StageStatus {
  const message = error instanceof Error ? error.message : String(error);
  if (before) return { ...before, error: message };
  return {
    key: stage.key,
    name: stage.name,
    repo: stage.repo,
    workflow: stage.workflow,
    workflowUrl: `https://github.com/${stage.repo}/actions/workflows/${stage.workflow}`,
    next: stage.next,
    state: "unknown",
    attention: null,
    run: null,
    jobs: [],
    rerunDueAt: null,
    lastSuccessAt: null,
    stale: false,
    usualMs: null,
    lastNoOpAt: null,
    unconfirmed: false,
    error: message,
    checkedAt: null,
    waitingOn: null,
  };
}

function overall(stages: StageStatus[]): PipelineStatus["state"] {
  if (stages.some((stage) => stage.attention || stage.error)) {
    return "attention";
  }
  if (
    stages.some(
      (stage) =>
        ["queued", "running", "rerun-due"].includes(stage.state) ||
        stage.waitingOn,
    )
  ) {
    return "running";
  }
  return "idle";
}
