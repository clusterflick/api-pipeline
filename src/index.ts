/**
 * The Clusterflick pipeline's live status: a sweep of GitHub Actions every two
 * minutes (`src/sweep.ts`), held by one Durable Object (`src/pipeline.ts`),
 * and served as one document at /status for manage.clusterflick.com to draw.
 *
 * Only handlers and the Durable Object are exported from here: workerd refuses
 * anything else in the entry module.
 */
export { PipelineState } from "./pipeline";

const STATUS_PATH = "/status";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== STATUS_PATH) {
      return new Response("Not found", { status: 404 });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }

    const status = await pipeline(env).status();
    const headers = new Headers({
      // A sweep lands every two minutes; a reader polling faster than this
      // gets the same document.
      "cache-control": "public, max-age=30",
      vary: "Origin",
    });
    const origin = request.headers.get("origin");
    if (origin && allowedOrigins(env).includes(origin)) {
      headers.set("access-control-allow-origin", origin);
    }

    if (!status) {
      return Response.json(
        { error: "No sweep has finished yet" },
        { status: 503, headers },
      );
    }
    return Response.json(status, { headers });
  },

  async scheduled(controller, env) {
    await pipeline(env).sweep(controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

const pipeline = (env: Env) =>
  env.PIPELINE.get(env.PIPELINE.idFromName("pipeline"));

const allowedOrigins = (env: Env) =>
  env.ALLOWED_ORIGINS.split(",").map((origin) => origin.trim());
