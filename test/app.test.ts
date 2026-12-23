import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { dedupe, type Paper } from "../src/paper.ts";
import { parseQuery } from "../src/query.ts";
import { crossrefFacts, trialOf } from "../src/sources.ts";
import { parseArxiv } from "../src/sources.ts";
import { requestLine } from "../src/log.ts";
import { ctxFor, replayFetch, type Scenario } from "./replay.ts";

const recorded: Scenario[] = JSON.parse(readFileSync(new URL("./fixtures/recorded.json", import.meta.url), "utf8"));
const by = (name: string): Scenario => {
  const s = recorded.find((x) => x.name === name);
  assert.ok(s, `no recorded scenario ${name}`);
  return s;
};
async function replay(name: string) {
  const s = by(name);
  const { fetch, misses } = replayFetch(s.entries);
  const r = await createApp(ctxFor(fetch, s.now))(s.path, new URLSearchParams(s.query));
  return { s, r, misses };
}

test("every recorded live scenario replays to the same reply without any network", async () => {
  assert.ok(recorded.length >= 9);
  for (const s of recorded) {
    const { r, misses } = await replay(s.name);
    assert.equal(r.status, s.status, s.name);
    assert.deepEqual(r.body, s.body, s.name);
    assert.deepEqual(misses, [], `${s.name} asked for something not recorded`);
  }
});

test("every successful reply has a readable answer, a confidence and a reason", async () => {
  for (const s of recorded.filter((x) => x.status === 200)) {
    const { r } = await replay(s.name);
    assert.ok((r.body.answer as string).length > 20, s.name);
    assert.ok(!/undefined|NaN|null/.test(`${r.body.answer} ${r.body.reason}`), s.name);
    assert.ok((r.body.confidence as number) > 0 && (r.body.confidence as number) <= 1, s.name);
    assert.ok((r.body.brief as string).length <= 80, s.name);
  }
});

test("retracted paper: flagged by Crossref, Europe PMC and OpenAlex, with the notice DOI", async () => {
  const { r } = await replay("retracted paper by DOI");
  assert.equal(r.status, 200);
  const p = (r.body.results as any[])[0];
  assert.equal(p.doi, "10.1016/s0140-6736(20)31180-6");
  assert.equal(p.retracted, true);
  for (const s of ["crossref:retraction-watch", "europepmc", "openalex"]) assert.ok(p.retraction_flagged_by.includes(s), s);
  assert.equal(p.retraction_notice, "10.1016/s0140-6736(20)31324-6");
  assert.equal(r.body.retracted_count, 1);
  assert.match(r.body.answer as string, /RETRACTED/);
  assert.equal(p.pmid, "32450107");
});

test("duplicate preprint: the arXiv record and the published record are one result", async () => {
  const { r } = await replay("preprint by arXiv ID");
  const res = r.body.results as any[];
  assert.equal(res.length, 1);
  assert.equal(res[0].arxiv_id, "1706.03762");
  assert.deepEqual(res[0].preprint_versions, ["arXiv:1706.03762"]);
  assert.equal(res[0].venue, "neural information processing systems");
});

test("dedupe folds a preprint into its journal version by Crossref relation, and by title and first author", () => {
  const base = { found_in: ["x"], is_preprint: false, retracted: false, retraction_sources: [] };
  const journal: Paper = { ...base, title: "A long and specific study title about widgets", doi: "10.1000/j.1", year: 2021, first_author: "Ada Lovelace", found_in: ["crossref"] };
  const pre: Paper = { ...base, title: "A long and specific study title about widgets", doi: "10.1101/2020.01.01.1", year: 2020, first_author: "Lovelace A", is_preprint: true, found_in: ["europepmc"] };
  const d = dedupe([pre, journal]);
  assert.equal(d.papers.length, 1);
  assert.equal(d.papers[0]!.doi, "10.1000/j.1");
  assert.deepEqual(d.papers[0]!.preprint_versions, ["10.1101/2020.01.01.1"]);
  const related = dedupe([{ ...pre, title: "Different words entirely", rel_preprint_of: ["10.1000/j.1"] }, journal]);
  assert.equal(related.papers.length, 1);
  // same title, different first author: two papers
  assert.equal(dedupe([{ ...pre, first_author: "Grace Hopper", is_preprint: false }, journal]).papers.length, 2);
});

test("query with no results: an honest empty answer naming the sources searched, not an invention", async () => {
  const { r } = await replay("no results");
  assert.equal(r.status, 200);
  assert.equal(r.body.total_matches, 0);
  assert.deepEqual(r.body.paper_titles, []);
  assert.deepEqual(r.body.dois, []);
  assert.match(r.body.answer as string, /No papers matched/);
  assert.ok((r.body.sources_searched as string[]).length >= 2);
});

test("unknown DOI is refused with 404, not answered", async () => {
  const { r } = await replay("unknown doi");
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "doi_not_found");
});

test("terminated trial: phase, status, reason and sites come from ClinicalTrials.gov", async () => {
  const { r } = await replay("terminated trial");
  const t = (r.body.trials as any[])[0];
  assert.equal(t.nct_id, "NCT04403646");
  assert.equal(t.status, "terminated");
  assert.equal(t.why_stopped, "low rate of covid patients");
  assert.equal(t.phase, "Not applicable");
  assert.equal(t.location_count, 1);
  assert.deepEqual(r.body.dois, ["NCT04403646"]);
});

test("trial with changed status: unknown status keeps its last known status, and an earlier 'as of' date is not answered", async () => {
  const { r } = await replay("trial status changed since date");
  const t = (r.body.trials as any[])[0];
  assert.equal(t.status, "unknown");
  assert.equal(t.last_known_status, "recruiting");
  assert.equal(t.status_requested_as_of, "2020-01-01");
  assert.equal(t.status_at_requested_date, "not available");
  assert.match(r.body.answer as string, /not stated/);
  assert.ok((r.body.confidence as number) <= 0.8);
});

test("trials returned beside papers for a trial question", async () => {
  const { r } = await replay("biomedical topic with trials");
  assert.ok((r.body.trials as any[]).length > 0);
  assert.ok((r.body.sources_searched as string[]).includes("clinicaltrials.gov"));
  const withdrawn = (r.body.trials as any[]).find((t) => t.status === "withdrawn");
  assert.ok(withdrawn?.status_note);
  assert.ok((r.body.retracted_count as number) >= 1);
});

test("research endpoint answers from the same records and lists source URLs", async () => {
  const { r } = await replay("research question about retraction");
  assert.equal(r.body.source_count, (r.body.sources as string[]).length);
  assert.ok((r.body.sources as string[])[0]!.startsWith("https://doi.org/"));
  assert.match(r.body.answer as string, /RETRACTED/);
});

test("every result has a stable identifier and the scope and date are stated", async () => {
  for (const s of recorded.filter((x) => x.status === 200 && x.path === "/search")) {
    const { r } = await replay(s.name);
    assert.match(r.body.searched_on as string, /^\d{4}-\d\d-\d\d$/);
    assert.match(r.body.scope as string, /\d{4}-\d\d-\d\d/);
    for (const p of (r.body.results as any[]) ?? []) assert.ok(p.id && p.title, s.name);
    assert.equal((r.body.paper_titles as unknown[]).length, (r.body.dois as unknown[]).length, s.name);
  }
});

test("refusals: empty query, too-vague query, long parameter, unknown path", async () => {
  const app = createApp(ctxFor(async () => { throw new TypeError("no network"); }, Date.UTC(2026, 11, 17)));
  assert.equal((await app("/search", new URLSearchParams({ query: "  " }))).body.error, "missing_query");
  assert.equal((await app("/search", new URLSearchParams({ query: "the of and" }))).body.error, "query_too_vague");
  assert.equal((await app("/search", new URLSearchParams({ query: "x".repeat(2100) }))).body.error, "param_too_long");
  assert.equal((await app("/nope", new URLSearchParams())).status, 404);
  const down = await app("/search", new URLSearchParams({ query: "graphene batteries" }));
  assert.equal(down.status, 503);
  assert.equal(down.body.error, "sources_unavailable");
});

test("query parsing: ids, year window, trial words, biomedical routing", () => {
  const now = Date.UTC(2026, 11, 17);
  assert.equal(parseQuery("what is 10.1016/S0140-6736(20)31180-6?", now).doi, "10.1016/s0140-6736(20)31180-6");
  assert.equal(parseQuery("PMID: 32450107", now).pmid, "32450107");
  assert.deepEqual(parseQuery("status of NCT04403646 and nct04321616", now).ncts, ["NCT04403646", "NCT04321616"]);
  assert.equal(parseQuery("arxiv:1706.03762v5", now).arxiv, "1706.03762");
  const y = parseQuery("semaglutide trials between 2019 and 2023", now);
  assert.equal(y.yearFrom, 2019);
  assert.equal(y.yearTo, 2023);
  assert.equal(y.trial, true);
  assert.equal(parseQuery("phase III recruiting trials of semaglutide", now).phase, "3");
  assert.equal(parseQuery("deep learning for solar panel defects", now).biomedical, false);
  assert.equal(parseQuery("metformin and cancer risk", now).biomedical, true);
  assert.equal(parseQuery("latest papers on graphene", now).yearFrom, 2022);
});

test("source parsers: Crossref retraction metadata, arXiv entries, trial contacts are not passed on", () => {
  const f = crossrefFacts({ DOI: "10.1234/X", title: ["t"], "updated-by": [{ DOI: "10.1234/n", type: "retraction", source: "publisher" }] });
  assert.equal(f.retracted, true);
  assert.equal(f.doi, "10.1234/x");
  assert.equal(crossrefFacts({ DOI: "10.1234/y", "updated-by": [{ DOI: "10.1234/c", type: "correction" }] }).retracted, false);
  const xml = `<opensearch:totalResults>1</opensearch:totalResults><entry><id>http://arxiv.org/abs/2101.00001v2</id><title>T  one</title><published>2021-01-01T00:00:00Z</published><summary>s</summary><author><name>A B</name></author><arxiv:doi>10.1234/pub</arxiv:doi></entry>`;
  const a = parseArxiv(xml).papers[0]!;
  assert.equal(a.arxiv_id, "2101.00001");
  assert.equal(a.published_version, "10.1234/pub");
  const t = trialOf({ protocolSection: { identificationModule: { nctId: "NCT00000001", briefTitle: "x" }, statusModule: { overallStatus: "RECRUITING" }, contactsLocationsModule: { locations: [{ facility: "F", city: "C", country: "K", contacts: [{ name: "Private", email: "a@b.c" }] }] } } });
  assert.ok(!JSON.stringify(t).includes("a@b.c"));
});

test("request log line carries route, query, status and no headers", () => {
  const line = requestLine({ at: new Date(0), route: "/search", query: new URLSearchParams({ query: "x" }), status: 200, ms: 3.4, ip: "1.2.3.4" });
  assert.match(line, /^req \{"ts":"1970-01-01T00:00:00.000Z","route":"\/search","query":\{"query":"x"\},"status":200/);
});

test("a DOI wrapped in markdown or quotes is read without the wrapping", () => {
  for (const q of ["What does `10.1093/ajrccm/aamag105` report?", "Summarise 10.1093/ajrccm/aamag105`", "*10.1093/ajrccm/aamag105*"])
    assert.equal(parseQuery(q, Date.parse("2026-12-23")).doi, "10.1093/ajrccm/aamag105");
});
