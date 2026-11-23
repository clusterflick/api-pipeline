/**
 * GitHub's REST API, read with conditional requests.
 *
 * Each response is reduced to what the status needs before it's kept, and kept
 * with its ETag: asked again, GitHub answers an unchanged resource with a 304,
 * which doesn't count against the rate limit. An idle pipeline costs a sweep
 * almost nothing.
 */

const API = "https://api.github.com";
const USER_AGENT = "clusterflick-api-pipeline (+https://clusterflick.com)";

/**
 * GitHub's Actions API answers a slow request with a 500 or 502 after about
 * ten seconds. Measured on Transform's jobs, it did on about half of requests
 * for a while, whatever the page size, and answered the next one in a second.
 * So up to three attempts, a short pause between.
 */
const ATTEMPTS = 3;
const RETRY_PAUSE_MS = 2000;

export interface CachedResponse<T> {
  etag: string;
  data: T;
}

/** Where reduced responses are kept between sweeps. */
export interface ResponseCache {
  get<T>(url: string): Promise<CachedResponse<T> | undefined>;
  put<T>(url: string, entry: CachedResponse<T>): Promise<void>;
}

export interface RateLimit {
  remaining: number;
  limit: number;
  resetAt: string;
}

export class GitHubError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
    detail: string,
  ) {
    super(`GitHub answered ${status} for ${url}: ${detail}`);
    this.name = "GitHubError";
  }
}

export class GitHub {
  /** As GitHub reported it on the last response with the headers. */
  rateLimit: RateLimit | null = null;

  constructor(
    private readonly token: string,
    private readonly cache: ResponseCache,
    private readonly pause = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ) {}

  /**
   * `path` from the API, reduced by `reduce`. A 304 hands back what `reduce`
   * made of it last time.
   */
  async get<T>(path: string, reduce: (body: any) => T): Promise<T> {
    const url = `${API}${path}`;
    const cached = await this.cache.get<T>(url);
    const response = await this.request(url, cached?.etag);

    if (response.status === 304 && cached) return cached.data;
    if (!response.ok) {
      throw new GitHubError(url, response.status, await detail(response));
    }

    const data = reduce(await response.json());
    const etag = response.headers.get("etag");
    if (etag) await this.cache.put(url, { etag, data });
    return data;
  }

  private async request(url: string, etag?: string) {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${this.token}`,
      "user-agent": USER_AGENT,
      "x-github-api-version": "2022-11-28",
    };
    if (etag) headers["if-none-match"] = etag;

    let response = await fetch(url, { headers });
    for (
      let attempt = 1;
      attempt < ATTEMPTS && response.status >= 500;
      attempt++
    ) {
      await response.body?.cancel();
      await this.pause(RETRY_PAUSE_MS);
      response = await fetch(url, { headers });
    }
    this.readRateLimit(response.headers);
    return response;
  }

  private readRateLimit(headers: Headers) {
    const remaining = headers.get("x-ratelimit-remaining");
    const limit = headers.get("x-ratelimit-limit");
    const reset = headers.get("x-ratelimit-reset");
    if (remaining === null || limit === null || reset === null) return;
    this.rateLimit = {
      remaining: Number(remaining),
      limit: Number(limit),
      resetAt: new Date(Number(reset) * 1000).toISOString(),
    };
  }
}

async function detail(response: Response) {
  const text = await response.text();
  try {
    const { message } = JSON.parse(text);
    if (typeof message === "string") return message;
  } catch {
    // Not JSON: an HTML error page, say. Its start is enough to go on.
  }
  return text.slice(0, 200);
}
