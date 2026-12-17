// Runs each scenario against the live sources once and saves every response, so the tests replay real data offline.
import { writeFileSync } from "node:fs";
import { createApp } from "../src/app.ts";
import { recordingFetch, type Entry, type Scenario } from "../test/replay.ts";

const scenarios: { name: string; path: string; query: Record<string, string> }[] = [
  { name: "retracted paper by DOI", path: "/search", query: { query: "10.1016/S0140-6736(20)31180-6" } },
  { name: "preprint by arXiv ID", path: "/search", query: { query: "arXiv:1706.03762" } },
  { name: "topic with preprint and published versions", path: "/search", query: { query: "attention is all you need transformer" } },
  { name: "no results", path: "/search", query: { query: "zzqxv flurbnotaword wibblesnark" } },
  { name: "terminated trial", path: "/search", query: { query: "NCT04403646" } },
  { name: "trial status changed since date", path: "/search", query: { query: "NCT04321616 status as of 2020-01-01" } },
  { name: "biomedical topic with trials", path: "/search", query: { query: "hydroxychloroquine covid-19 randomized trial" } },
  { name: "research question about retraction", path: "/research", query: { question: "Is 10.1016/S0140-6736(20)31180-6 retracted?" } },
  { name: "unknown doi", path: "/search", query: { query: "10.9999/doesnotexist.123456" } },
];

const out: Scenario[] = [];
for (const s of scenarios) {
  const entries: Record<string, Entry> = {};
  const now = Date.now();
  const app = createApp({ fetch: recordingFetch((u, i) => fetch(u, i), entries), now: () => now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs: 15000 });
  const r = await app(s.path, new URLSearchParams(s.query));
  console.log(s.name, r.status);
  out.push({ ...s, now, entries, status: r.status, body: r.body });
}
writeFileSync(new URL("../test/fixtures/recorded.json", import.meta.url), JSON.stringify(out, null, 1));
