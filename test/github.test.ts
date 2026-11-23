import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHub, GitHubError, type CachedResponse } from "../src/github";

afterEach(() => {
  vi.restoreAllMocks();
});

function memoryCache() {
  const entries = new Map<string, CachedResponse<unknown>>();
  return {
    entries,
    get: async <T>(url: string) =>
      entries.get(url) as CachedResponse<T> | undefined,
    put: async <T>(url: string, entry: CachedResponse<T>) => {
      entries.set(url, entry);
    },
  };
}

const RATE_HEADERS = {
  "x-ratelimit-remaining": "4990",
  "x-ratelimit-limit": "5000",
  "x-ratelimit-reset": "1795457269",
};

describe("GitHub", () => {
  it("keeps the reduced body with its ETag and reuses it on a 304", async () => {
    const cache = memoryCache();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json(
          { value: 1, extra: "x" },
          { headers: { etag: '"a"', ...RATE_HEADERS } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 304, headers: RATE_HEADERS }),
      );
    const github = new GitHub("token", cache, async () => {});
    const reduce = (body: any) => body.value as number;

    expect(await github.get("/thing", reduce)).toBe(1);
    expect(await github.get("/thing", reduce)).toBe(1);

    const second = new Request(
      fetchSpy.mock.calls[1][0],
      fetchSpy.mock.calls[1][1],
    );
    expect(second.headers.get("if-none-match")).toBe('"a"');
    expect(second.headers.get("authorization")).toBe("Bearer token");
    expect(second.headers.get("user-agent")).toMatch(
      /^clusterflick-api-pipeline/,
    );
    expect(cache.entries.get("https://api.github.com/thing")).toEqual({
      etag: '"a"',
      data: 1,
    });
    expect(github.rateLimit).toEqual({
      remaining: 4990,
      limit: 5000,
      resetAt: "2026-11-23T18:07:49.000Z",
    });
  });

  it("goes again on a 5xx, up to three attempts", async () => {
    const pause = vi.fn(async () => {});
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ message: "Server Error" }, { status: 500 }),
      )
      .mockResolvedValueOnce(
        new Response("<html>Bad gateway</html>", { status: 502 }),
      )
      .mockResolvedValueOnce(Response.json({ value: 2 }));
    const github = new GitHub("token", memoryCache(), pause);

    expect(await github.get("/thing", (body) => body.value)).toBe(2);
    expect(pause).toHaveBeenCalledTimes(2);
  });

  it("gives up after three, saying what GitHub said", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ message: "Server Error" }, { status: 500 }),
    );
    const github = new GitHub("token", memoryCache(), async () => {});

    await expect(github.get("/thing", (body) => body)).rejects.toThrow(
      "GitHub answered 500 for https://api.github.com/thing: Server Error",
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("doesn't retry a 4xx", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ message: "Not Found" }, { status: 404 }),
    );
    const github = new GitHub("token", memoryCache(), async () => {});

    const error = await github.get("/thing", (body) => body).catch((e) => e);
    expect(error).toBeInstanceOf(GitHubError);
    expect(error.status).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
