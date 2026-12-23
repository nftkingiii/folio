import { HttpError, type Ctx, type Reply } from "./core.ts";
import { explain, shape, shapeResearch } from "./explain.ts";
import { createSearch } from "./search.ts";

export const defaultCtx = (): Ctx => ({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs: 8000,
});

export function createApp(ctx: Ctx = defaultCtx()) {
  const search = createSearch(ctx);
  const p = (q: URLSearchParams, k: string): string => q.get(k) ?? "";

  // ACADEMIC_SEARCH_GENERAL takes `query`; RESEARCH_QUERY_GENERAL takes `question`. Both answer from the same records.
  const routes: Record<string, (q: URLSearchParams) => Promise<Record<string, unknown>>> = {
    "/search": async (q) => {
      const o = await search(p(q, "query"));
      return { ...shape(o), ...explain(o) };
    },
    "/research": async (q) => {
      const o = await search(p(q, "question"));
      return { ...shapeResearch(o), ...explain(o) };
    },
  };

  return async function handle(path: string, query: URLSearchParams): Promise<Reply> {
    const route = routes[path];
    if (!route) return { status: 404, body: { error: "not_found" } };
    for (const v of query.values()) {
      if (v.length > 2000) return { status: 400, body: { error: "param_too_long", max: 2000 } };
    }
    try {
      // a source can drop out briefly; one retry before refusing for want of any answering source
      const body = await route(query).catch(async (e) => {
        if (!(e instanceof HttpError) || e.code !== "sources_unavailable") throw e;
        await ctx.sleep(800);
        return route(query);
      });
      return { status: 200, body };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code, ...e.extra } };
      return { status: 502, body: { error: "upstream_failure" } };
    }
  };
}
