// Turns a search outcome into the reply body, and writes the plain-language answer, a confidence and the reason for it.
// folio.yaml points the signal mapping at these three fields (label -> answer, confidence -> confidence, reason -> reason).
// Every sentence is built only from fields found in the sources; nothing is added from memory.

import { SOURCE_NAMES, type Outcome } from "./search.ts";
import { stableId, urlOf, type Paper } from "./paper.ts";
import type { Trial } from "./sources.ts";

type Body = Record<string, unknown>;

const names = (list: string[]): string => {
  const n = list.map((s) => SOURCE_NAMES[s] ?? s);
  return n.length <= 1 ? (n[0] ?? "no source") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
};
const num = (n: number): string => n.toLocaleString("en-US");
const cap = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);

/** Sources that read this paper's retraction metadata, so "not retracted" is only ever said of those. */
function checkedBy(p: Paper): string[] {
  const by = new Set<string>();
  for (const s of p.found_in) if (["europepmc", "pubmed", "openalex", "crossref"].includes(s)) by.add(s);
  if (p.crossref_checked) by.add("crossref");
  return [...by];
}

export function paperJson(p: Paper): Body {
  const by = checkedBy(p);
  const o: Body = {
    id: stableId(p),
    title: p.title,
    year: p.year ?? null,
    venue: p.venue ?? null,
    study_type: p.study_type ?? null,
    doi: p.doi ?? null,
    pmid: p.pmid ?? null,
    pmcid: p.pmcid ?? null,
    arxiv_id: p.arxiv_id ?? null,
    url: urlOf(p),
    first_author: p.first_author ?? null,
    is_preprint: p.is_preprint,
    retracted: p.retracted,
    retraction_flagged_by: p.retraction_sources,
    retraction_checked_in: by,
    found_in: p.found_in,
  };
  if (p.retraction_notice) o.retraction_notice = p.retraction_notice;
  if (p.expression_of_concern) o.expression_of_concern = true;
  if (p.preprint_versions?.length) o.preprint_versions = p.preprint_versions;
  if (p.published_version) o.published_version = p.published_version;
  return o;
}

const label = (p: Paper): string => {
  const bits = [p.year, p.venue].filter(Boolean).join(", ");
  return `${p.retracted ? "[RETRACTED] " : ""}${clip(p.title, 140)}${bits ? ` (${bits})` : ""} ${stableId(p)}`;
};

function retractionSentence(p: Paper): string {
  if (p.retracted) {
    const src = p.retraction_sources.map((s) => (s.startsWith("crossref:") ? `Crossref (${s.slice(9)})` : (SOURCE_NAMES[s] ?? s)));
    const notice = p.retraction_notice ? `; the notice is ${p.retraction_notice.startsWith("PMID:") ? p.retraction_notice : `doi:${p.retraction_notice}`}` : "";
    return `It has been RETRACTED, flagged by ${[...new Set(src)].join(", ")}${notice}.`;
  }
  const by = checkedBy(p);
  const eoc = p.expression_of_concern ? " It carries an expression of concern." : "";
  return by.length ? `No retraction is flagged in ${names(by)}.${eoc}` : `Its retraction status was not checked: no retraction database covers this record.${eoc}`;
}

function trialSentence(t: Trial): string {
  const where = t.location_count ? `${t.location_count} site${t.location_count === 1 ? "" : "s"} in ${t.countries.slice(0, 5).join(", ")}${t.countries.length > 5 ? " and others" : ""}` : "no sites listed";
  const asOf = t.status_requested_as_of
    ? t.status_at_requested_date === "not available"
      ? ` The status on ${t.status_requested_as_of} is not stated: the record changed on ${t.last_update_posted}.`
      : ` On ${t.status_requested_as_of} the record already said ${t.status}.`
    : "";
  return `${t.nct_id} (${clip(t.title, 120)}) is ${t.phase}, status ${t.status}${t.status_verified ? `, sponsor last verified ${t.status_verified}` : ""}; ${where}.${t.status_note ? ` ${t.status_note}` : ""}${asOf}`;
}

/** Body fields for the intent plus the full records. */
export function shape(o: Outcome): Body {
  const items = o.papers.map(paperJson);
  const trialIds = o.trials.map((t) => t.nct_id);
  const titles = [...o.papers.map((p) => p.title), ...o.trials.map((t) => t.title)];
  const ids = [...o.papers.map((p) => stableId(p)), ...trialIds];
  const retracted = o.papers.filter((p) => p.retracted);
  const body: Body = {
    query: o.parsed.raw,
    mode: o.mode,
    searched_on: o.today,
    scope: scopeText(o),
    sources_searched: o.searched,
    sources_failed: o.failed,
    year_window: o.parsed.yearNote ?? null,
    total_matches: o.mode === "nct" ? o.trials.length : o.total_matches,
    total_matches_counts: o.total_basis,
    returned: titles.length,
    paper_titles: titles,
    dois: ids,
    results: items,
    retracted_count: retracted.length,
    preprints_merged: o.merged,
  };
  if (o.trials.length || o.parsed.trial) {
    body.trials = o.trials;
    body.trials_total = o.trials_total;
    body.trial_status_as_of = o.trials_data_date ?? o.today;
  }
  return body;
}

export function scopeText(o: Outcome): string {
  const p = o.parsed;
  const parts = [`${o.mode === "topic" ? "Searched" : "Looked up in"} ${names(o.searched)} on ${o.today}`];
  if (o.failed.length) parts.push(`${names(o.failed)} did not answer`);
  if (p.yearNote) parts.push(p.yearNote);
  parts.push(o.mode === "topic" ? `top ${o.papers.length} of ${num(o.pool_size)} distinct records by relevance, preprints folded into their published versions` : "one record");
  if (o.trials.length || p.trial) parts.push(`trial statuses are as registered on ClinicalTrials.gov, data refreshed ${o.trials_data_date ?? o.today}`);
  if (o.papers.length) parts.push("retractions are read from Crossref (publisher and Retraction Watch notices), Europe PMC, PubMed and OpenAlex");
  return parts.join("; ") + ".";
}

function lead(o: Outcome): string {
  const q = o.parsed;
  const topic = q.terms.join(" ");
  if (o.mode === "doi" || o.mode === "pmid" || o.mode === "arxiv") {
    const p = o.papers[0]!;
    const bits = [p.year, p.venue].filter(Boolean).join(", ");
    const type = p.study_type ? `, a ${p.study_type}` : "";
    const pre = p.preprint_versions?.length ? ` Preprint version${p.preprint_versions.length > 1 ? "s" : ""} ${p.preprint_versions.join(", ")} ${p.preprint_versions.length > 1 ? "are" : "is"} folded into this record.` : "";
    const pub = p.is_preprint && p.published_version ? ` A journal version exists: doi:${p.published_version}.` : "";
    return `${stableId(p)} is "${p.title}"${bits ? ` (${bits})` : ""}${type}. ${retractionSentence(p)}${pre}${pub}`;
  }
  if (o.mode === "nct") return o.trials.map(trialSentence).join(" ");
  const trialPart = o.trials.length ? ` Trials: ${o.trials.slice(0, 3).map(trialSentence).join(" ")}` : q.trial ? " No registered trial matched on ClinicalTrials.gov." : "";
  if (!o.papers.length) {
    return `No papers matched "${topic}" in ${names(o.searched)} on ${o.today}${q.yearNote ? ` (${q.yearNote})` : ""}.${trialPart}`;
  }
  const list = o.papers
    .slice(0, 5)
    .map((p, i) => `${i + 1}. ${label(p)}`)
    .join("; ");
  const flagged = o.papers.filter((p) => p.retracted).length;
  const warn = flagged ? ` ${flagged} of the ${o.papers.length} returned ${flagged === 1 ? "is" : "are"} RETRACTED.` : "";
  return `${num(o.total_matches)} records match "${topic}"${q.yearNote ? ` (${q.yearNote})` : ""}; top ${Math.min(5, o.papers.length)}: ${list}.${warn}${trialPart}`;
}

export function confidenceOf(o: Outcome): number {
  const wanted = o.searched.length + o.failed.length;
  let c = o.mode === "topic" ? 0.9 : 0.97;
  if (o.mode === "topic" && !o.papers.length && !o.trials.length) c = 0.85;
  if (o.failed.length) c -= 0.1 * Math.min(2, o.failed.length) * (o.failed.length / Math.max(1, wanted) + 0.5);
  if (o.papers.length && !o.crossref_checked) c -= 0.05;
  if (o.trials.some((t) => t.status_at_requested_date === "not available")) c = Math.min(c, 0.8);
  return Math.round(Math.max(0.3, Math.min(0.99, c)) * 100) / 100;
}

function reasonOf(o: Outcome): string {
  const bits: string[] = [];
  if (o.mode === "doi") bits.push(`Identified by DOI in ${names(o.searched)}; records with the same DOI are one work.`);
  else if (o.mode === "pmid") bits.push(`Identified by PubMed ID in ${names(o.searched)}.`);
  else if (o.mode === "arxiv") bits.push(`Identified by arXiv ID in ${names(o.searched)}; the journal version is linked only when a source states it.`);
  else if (o.mode === "nct") bits.push("Read from the ClinicalTrials.gov v2 registration, which is the registry's current record.");
  else bits.push(`Relevance-ranked results from ${names(o.searched)}, interleaved so no one source sets the order; ${o.merged} duplicate or preprint record${o.merged === 1 ? "" : "s"} merged by shared DOI, PMID, arXiv ID, Crossref preprint link or identical title and first author.`);
  if (o.papers.length) bits.push(o.crossref_checked ? "Retraction flags come from Crossref update metadata (publisher and Retraction Watch) and from Europe PMC, PubMed and OpenAlex where they hold the record." : "Crossref did not return these records, so retraction flags come only from the sources that found them.");
  if (o.failed.length) bits.push(`${names(o.failed)} did not answer, so results from it are missing.`);
  if (o.trials.length) bits.push("Trial status and phase are the registry's own values; a status whose sponsor verification is old is reported as registered, with the verification date.");
  bits.push("Identifiers, titles, years and venues are copied from the records; no field is filled from memory.");
  return bits.join(" ");
}

export function explain(o: Outcome): { answer: string; confidence: number; reason: string; brief: string } {
  const answer = lead(o);
  return { answer, confidence: confidenceOf(o), reason: reasonOf(o), brief: briefOf(o) };
}

/** One plain sentence of at most 80 characters. */
export function briefOf(o: Outcome): string {
  if (o.mode === "nct") {
    const t = o.trials[0]!;
    return clip(`${t.nct_id}: ${t.phase}, ${t.status}.`, 80);
  }
  if (o.mode === "doi" || o.mode === "pmid" || o.mode === "arxiv") {
    const p = o.papers[0]!;
    return clip(`${p.retracted ? "Retracted: " : ""}${p.title}`, 80);
  }
  if (!o.papers.length) return "No matching papers found.";
  return clip(`${num(o.total_matches)} matches; top: ${o.papers[0]!.title}`, 80);
}

/** The RESEARCH_QUERY_GENERAL view: the same records, answered as a question and listed as sources. */
export function shapeResearch(o: Outcome): Body {
  const sources = [...o.papers.map(urlOf), ...o.trials.map((t) => t.url)];
  const e = explain(o);
  return {
    question: o.parsed.raw,
    searched_on: o.today,
    scope: scopeText(o),
    sources_searched: o.searched,
    sources_failed: o.failed,
    source_count: sources.length,
    sources,
    results: o.papers.map(paperJson),
    ...(o.trials.length ? { trials: o.trials, trial_status_as_of: o.trials_data_date ?? o.today } : {}),
    brief: e.brief,
  };
}
