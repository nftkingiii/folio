export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface Ctx {
  fetch: FetchFn;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

/** Generic client name only: no personal email or contact detail goes to any source. */
export const USER_AGENT = "Folio/0.1 (scholarly literature search miner)";

export const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
export const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class TtlCache<V> {
  private m = new Map<string, { v: V; at: number }>();
  constructor(
    private ttlMs: number,
    private now: () => number,
    private max = 2000,
  ) {}
  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (this.now() - e.at >= this.ttlMs) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V): void {
    if (this.m.size >= this.max) this.m.clear();
    this.m.set(k, { v, at: this.now() });
  }
}

async function get(ctx: Ctx, url: string): Promise<{ status: number; text: string }> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await ctx.fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json, application/atom+xml;q=0.9" }, signal: AbortSignal.timeout(ctx.timeoutMs) });
    } catch {
      throw new HttpError(502, "source_unreachable");
    }
    // a rate-limited source gets one more try after a short wait
    if (res.status !== 429 || attempt >= 1) break;
    await ctx.sleep(1500);
  }
  return { status: res.status, text: await res.text() };
}

export async function fetchJson(ctx: Ctx, url: string): Promise<{ status: number; json: any }> {
  const { status, text } = await get(ctx, url);
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body: leave null */
  }
  return { status, json };
}

export async function fetchText(ctx: Ctx, url: string): Promise<{ status: number; text: string }> {
  return get(ctx, url);
}

/** Lower-case letters and digits only, for comparing titles across sources. */
export const normTitle = (t: string): string =>
  t
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/^(retracted|withdrawn)\s*:\s*/, "")
    .replace(/<[^>]+>/g, "")
    .replace(/[^a-z0-9]+/g, "");

export const cleanTitle = (t: unknown): string =>
  String(t ?? "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "");

export const normDoi = (d: unknown): string | undefined => {
  if (typeof d !== "string" || !d) return undefined;
  const m = /10\.\d{4,9}\/\S+/i.exec(d.trim());
  return m ? m[0].replace(/[.,;?!`'*\]}]+$/, "").toLowerCase() : undefined;
};
