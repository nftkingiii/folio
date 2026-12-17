// The search itself: picks sources for the question, runs them side by side, checks retractions,
// folds preprint and published versions together, and returns records with identifiers.
// A source that fails is named in the reply; if nothing answers the request is refused.

import { day, HttpError, normDoi, TtlCache, type Ctx } from "./core.ts";
import { dedupe, idOf, stableId, urlOf, type Paper } from "./paper.ts";
import { parseQuery, trialTerms, type Parsed } from "./query.ts";
import {
  arxiv,
  arxivById,
  crossrefByDoi,
  crossrefCheck,
  crossrefSearch,
  europePmc,
  openAlex,
  openAlexByDoi,
  pubmedSearch,
  pubmedSummaries,
  trialById,
  trialsDataDate,
  trialsSearch,
  type CrossrefFacts,
  type Hits,
  type Trial,
} from "./sources.ts";

export const MAX_RESULTS = 10;
const POOL = 12; // candidates asked of each source before merging
const MAX_TERMS = 8;

export const SOURCE_NAMES: Record<string, string> = {
  europepmc: "Europe PMC",
  pubmed: "PubMed",
  openalex: "OpenAlex",
  crossref: "Crossref",
  arxiv: "arXiv",
  "clinicaltrials.gov": "ClinicalTrials.gov",
};

export interface Outcome {
  parsed: Parsed;
  mode: "topic" | "doi" | "pmid" | "arxiv" | "nct";
  papers: Paper[];
  /** Every distinct paper found before the cut to MAX_RESULTS. */
  pool_size: number;
  merged: number;
  total_matches: number;
  /** What total_matches counts, in words. */
  total_basis: string;
  trials: Trial[];
  trials_total: number;
  trials_data_date?: string;
  searched: string[];
  failed: string[];
  crossref_checked: boolean;
  today: string;
}

type Job<T> = { name: string; run: () => Promise<T> };

async function settle<T>(jobs: Job<T>[]): Promise<{ done: Map<string, T>; failed: string[] }> {
  const res = await Promise.allSettled(jobs.map((j) => j.run()));
  const done = new Map<string, T>();
  const failed: string[] = [];
  res.forEach((r, i) => (r.status === "fulfilled" ? done.set(jobs[i]!.name, r.value) : failed.push(jobs[i]!.name)));
  return { done, failed };
}

/** Takes one from each list in turn, so no single source decides the order. */
function interleave(lists: Paper[][]): Paper[] {
  const out: Paper[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]!);
  return out;
}

function applyCrossref(papers: Paper[], facts: Map<string, CrossrefFacts>): void {
  for (const p of papers) {
    const f = p.doi ? facts.get(p.doi) : undefined;
    if (!f) continue;
    p.crossref_checked = true;
    p.rel_preprint_of = [...new Set([...(p.rel_preprint_of ?? []), ...f.preprint_of])];
    p.rel_has_preprint = [...new Set([...(p.rel_has_preprint ?? []), ...f.has_preprint])];
    if (f.retracted) {
      p.retracted = true;
      p.retraction_sources = [...new Set([...p.retraction_sources, ...f.retraction_sources])];
      p.retraction_notice ??= f.retraction_notice;
    }
    if (f.expression_of_concern) p.expression_of_concern = true;
    if (f.is_notice) p.study_type = "retraction notice";
    if (p.is_preprint && f.preprint_of[0] && !p.published_version) p.published_version = f.preprint_of[0];
  }
}

/** Ask Crossref about the DOIs of the leading candidates, so retractions and versions are known before the cut. */
async function crossrefPass(ctx: Ctx, papers: Paper[]): Promise<{ ok: boolean }> {
  const dois = papers.filter((p) => p.doi && !p.crossref_checked && !p.found_in.includes("crossref")).map((p) => p.doi!);
  if (!dois.length) return { ok: true };
  try {
    applyCrossref(papers, await crossrefCheck(ctx, dois));
    for (const p of papers) if (p.found_in.includes("crossref")) p.crossref_checked = true;
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

const notices = (p: Paper): number => (p.study_type === "retraction notice" ? 1 : 0);

function finish(papers: Paper[]): { papers: Paper[]; merged: number } {
  const d = dedupe(papers);
  // retraction notices describe a retracted paper; they follow the papers themselves
  const sorted = [...d.papers.filter((p) => !notices(p)), ...d.papers.filter(notices)];
  return { papers: sorted, merged: d.merged };
}

// ---------- identifier lookups ----------

async function lookupDoi(ctx: Ctx, doi: string): Promise<Pick<Outcome, "papers" | "searched" | "failed">> {
  const jobs: Job<Paper | undefined>[] = [
    { name: "crossref", run: () => crossrefByDoi(ctx, doi) },
    { name: "openalex", run: () => openAlexByDoi(ctx, doi) },
    {
      name: "europepmc",
      run: async () => (await europePmc(ctx, [], {}, { size: 2, exact: `DOI:"${doi}"` })).papers.find((p) => p.doi === doi) ?? undefined,
    },
  ];
  const { done, failed } = await settle(jobs);
  const found = [...done.values()].filter((p): p is Paper => !!p);
  const searched = [...done.keys()];
  if (!searched.length) throw new HttpError(503, "sources_unavailable", { doi });
  if (!found.length) throw new HttpError(404, "doi_not_found", { doi, searched });
  const cr = done.get("crossref");
  if (cr) cr.crossref_checked = true;
  // DOI is the identity here: records found by DOI are the same work even when sources title it differently
  const [first, ...rest] = found;
  let one = first!;
  for (const o of rest) one = dedupe([one, { ...o, title: one.title }]).papers[0]!;
  one.doi = doi;
  one.title = first!.title;
  return { papers: [one], searched, failed };
}

async function lookupPmid(ctx: Ctx, pmid: string): Promise<Pick<Outcome, "papers" | "searched" | "failed">> {
  const jobs: Job<Paper[]>[] = [
    { name: "pubmed", run: () => pubmedSummaries(ctx, [pmid]) },
    { name: "europepmc", run: async () => (await europePmc(ctx, [], {}, { size: 2, exact: `EXT_ID:${pmid} AND SRC:MED` })).papers },
  ];
  const { done, failed } = await settle(jobs);
  const found = [...done.values()].flat();
  if (!done.size) throw new HttpError(503, "sources_unavailable", { pmid });
  if (!found.length) throw new HttpError(404, "pmid_not_found", { pmid, searched: [...done.keys()] });
  const f = finish(found.map((p) => ({ ...p, pmid: p.pmid ?? pmid })));
  return { papers: f.papers.slice(0, 1), searched: [...done.keys()], failed };
}

async function lookupArxiv(ctx: Ctx, id: string): Promise<Pick<Outcome, "papers" | "searched" | "failed">> {
  let ax: Paper | undefined;
  try {
    ax = await arxivById(ctx, id);
  } catch {
    throw new HttpError(503, "sources_unavailable", { arxiv_id: id });
  }
  if (!ax) throw new HttpError(404, "arxiv_id_not_found", { arxiv_id: id, searched: ["arxiv"] });
  const searched = ["arxiv"], failed: string[] = [];
  const found: Paper[] = [ax];
  // the preprint's own DOI is in DataCite, not Crossref, so the journal version is found through OpenAlex or arXiv's published-DOI field
  const jobs: Job<Paper | undefined>[] = [{ name: "openalex", run: () => openAlexByDoi(ctx, ax!.doi!) }];
  if (ax.published_version) jobs.push({ name: "crossref", run: () => crossrefByDoi(ctx, ax!.published_version!) });
  const r = await settle(jobs);
  searched.push(...r.done.keys());
  failed.push(...r.failed);
  for (const p of r.done.values()) if (p) found.push(p);
  const oa = r.done.get("openalex");
  if (oa && oa.doi && oa.doi !== ax.doi && !oa.is_preprint) ax.published_version ??= oa.doi;
  return { papers: finish(found.map((p) => (p === ax ? p : { ...p, arxiv_id: p.arxiv_id ?? id }))).papers.slice(0, 1), searched, failed };
}

// ---------- topic search ----------

async function topicSearch(ctx: Ctx, q: Parsed): Promise<{ papers: Paper[]; pool: number; merged: number; total: number; basis: string; searched: string[]; failed: string[] }> {
  const terms = q.terms.slice(0, MAX_TERMS);
  const w = { yearFrom: q.yearFrom, yearTo: q.yearTo };
  const jobs: Job<Hits>[] = [];
  if (q.biomedical) {
    jobs.push({ name: "europepmc", run: () => europePmc(ctx, terms, w, { size: POOL }) });
    jobs.push({
      name: "pubmed",
      run: async () => {
        const s = await pubmedSearch(ctx, terms, w, POOL);
        return { total: s.total, papers: await pubmedSummaries(ctx, s.ids) };
      },
    });
    jobs.push({ name: "openalex", run: () => openAlex(ctx, terms, w, { size: POOL }) });
  } else {
    jobs.push({ name: "openalex", run: () => openAlex(ctx, terms, w, { size: POOL }) });
    jobs.push({ name: "crossref", run: () => crossrefSearch(ctx, terms, w, POOL) });
    jobs.push({ name: "arxiv", run: () => arxiv(ctx, terms, w, { size: POOL }) });
  }
  const { done, failed: failedRaw } = await settle(jobs);
  const failed = failedRaw.map((n) => (n === "crossref" ? "crossref (search)" : n));
  if (!done.size) throw new HttpError(503, "sources_unavailable", { sources_failed: failed });
  const order = jobs.map((j) => j.name).filter((n) => done.has(n));
  const pool = interleave(order.map((n) => done.get(n)!.papers));
  // Crossref sees the leading candidates' DOIs before the cut, for retractions and version links
  const lead = dedupe(pool).papers.slice(0, 40);
  const cr = await crossrefPass(ctx, lead);
  const searched = [...order];
  if (cr.ok && lead.some((p) => p.crossref_checked) && !searched.includes("crossref")) searched.push("crossref");
  if (!cr.ok) failed.push("crossref (retraction check)");
  const f = finish(lead);
  const totals = order.map((n) => ({ n, t: done.get(n)!.total }));
  const top = totals.reduce((a, b) => (b.t > a.t ? b : a));
  return {
    papers: f.papers.slice(0, MAX_RESULTS),
    pool: f.papers.length,
    merged: f.merged,
    total: top.t,
    basis: `matching records in ${SOURCE_NAMES[top.n]}, the largest count among the sources searched (sources overlap, so counts are not added)`,
    searched,
    failed,
  };
}

// ---------- trials ----------

const asOfNote = (t: Trial, asOf: string | undefined): Trial => {
  if (!asOf) return t;
  // ClinicalTrials.gov's public API gives the current record only. A status is known as of a date only if the record has not changed since then.
  const changed = t.last_update_posted && t.last_update_posted > asOf;
  return {
    ...t,
    status_requested_as_of: asOf,
    status_at_requested_date: changed ? "not available" : t.status,
    ...(changed ? { status_at_requested_date_note: `The record was updated on ${t.last_update_posted}, after ${asOf}; the public API does not give earlier versions, so the status on ${asOf} is not stated.` } : {}),
  } as Trial;
};

async function trialPass(ctx: Ctx, q: Parsed): Promise<{ trials: Trial[]; total: number; ok: boolean; date?: string }> {
  try {
    const dateP = trialsDataDate(ctx);
    if (q.ncts.length) {
      const got = await Promise.all(q.ncts.slice(0, 5).map((n) => trialById(ctx, n)));
      const trials = got.filter((t): t is Trial => !!t);
      return { trials: trials.map((t) => asOfNote(t, q.asOf)), total: trials.length, ok: true, date: await dateP };
    }
    const t = trialTerms(q).slice(0, MAX_TERMS);
    if (!t.length) return { trials: [], total: 0, ok: true, date: await dateP };
    const r = await trialsSearch(ctx, t, { size: 5, phase: q.phase, status: q.trialStatus });
    return { trials: r.trials.map((x) => asOfNote(x, q.asOf)), total: r.total, ok: true, date: await dateP };
  } catch {
    return { trials: [], total: 0, ok: false };
  }
}

// ---------- entry point ----------

export function createSearch(ctx: Ctx) {
  const cache = new TtlCache<Outcome>(600_000, ctx.now);

  return async function search(rawQuery: string): Promise<Outcome> {
    const key = (rawQuery ?? "").trim().toLowerCase();
    const hit = cache.get(key);
    if (hit) return hit;
    const q = parseQuery(rawQuery, ctx.now());
    const today = day(ctx.now());
    const base = { parsed: q, today, trials: [] as Trial[], trials_total: 0, merged: 0, pool_size: 0 };

    let out: Outcome;
    if (q.doi) {
      const r = await lookupDoi(ctx, q.doi);
      await crossrefPass(ctx, r.papers);
      out = { ...base, mode: "doi", ...r, total_matches: 1, total_basis: "the record for this DOI", pool_size: 1, crossref_checked: r.papers.some((p) => p.crossref_checked) };
    } else if (q.pmid) {
      const r = await lookupPmid(ctx, q.pmid);
      const cr = await crossrefPass(ctx, r.papers);
      if (!cr.ok) r.failed.push("crossref");
      out = { ...base, mode: "pmid", ...r, total_matches: 1, total_basis: "the record for this PubMed ID", pool_size: 1, crossref_checked: r.papers.some((p) => p.crossref_checked) };
    } else if (q.arxiv) {
      const r = await lookupArxiv(ctx, q.arxiv);
      const cr = await crossrefPass(ctx, r.papers);
      if (!cr.ok) r.failed.push("crossref");
      out = { ...base, mode: "arxiv", ...r, total_matches: 1, total_basis: "the record for this arXiv ID", pool_size: 1, crossref_checked: r.papers.some((p) => p.crossref_checked) };
    } else if (q.ncts.length) {
      const tp = await trialPass(ctx, q);
      if (!tp.ok) throw new HttpError(503, "sources_unavailable", { sources_failed: ["clinicaltrials.gov"] });
      if (!tp.trials.length) throw new HttpError(404, "trial_not_found", { nct_ids: q.ncts, searched: ["clinicaltrials.gov"] });
      out = { ...base, mode: "nct", papers: [], total_matches: tp.trials.length, total_basis: "trial registrations for the NCT IDs asked", trials: tp.trials, trials_total: tp.total, trials_data_date: tp.date, searched: ["clinicaltrials.gov"], failed: [], crossref_checked: false };
    } else {
      if (!q.terms.length) throw new HttpError(400, "query_too_vague", { detail: "name a topic, a DOI, a PMID, an arXiv ID or an NCT ID" });
      const [topic, tp] = await Promise.all([topicSearch(ctx, q), q.trial ? trialPass(ctx, q) : Promise.resolve(undefined)]);
      const searched = [...topic.searched], failed = [...topic.failed];
      if (tp) (tp.ok ? searched : failed).push("clinicaltrials.gov");
      out = {
        ...base,
        mode: "topic",
        papers: topic.papers,
        pool_size: topic.pool,
        merged: topic.merged,
        total_matches: topic.total,
        total_basis: topic.basis,
        trials: tp?.trials ?? [],
        trials_total: tp?.total ?? 0,
        trials_data_date: tp?.date,
        searched,
        failed,
        crossref_checked: topic.papers.some((p) => p.crossref_checked),
      };
    }
    cache.set(key, out);
    return out;
  };
}

export { idOf, stableId, urlOf, normDoi };
