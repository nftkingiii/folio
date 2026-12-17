// One paper as every source is turned into it, and the version/retraction merge across sources.

import { normDoi, normTitle } from "./core.ts";

export interface Paper {
  title: string;
  year?: number;
  venue?: string;
  study_type?: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxiv_id?: string;
  openalex_id?: string;
  /** Where this record came from: europepmc, pubmed, openalex, crossref, arxiv. */
  found_in: string[];
  is_preprint: boolean;
  retracted: boolean;
  /** Which sources say it is retracted, e.g. crossref:retraction-watch, europepmc, openalex, pubmed. */
  retraction_sources: string[];
  retraction_notice?: string;
  expression_of_concern?: boolean;
  /** Identifiers of preprint versions folded into this record. */
  preprint_versions?: string[];
  /** For a preprint whose journal version is known but was not in the results. */
  published_version?: string;
  first_author?: string;
  abstract?: string;
  /** True when Crossref returned this DOI's own record, so its update and retraction metadata was read. */
  crossref_checked?: boolean;
  /** Crossref relations, used only for merging. */
  rel_preprint_of?: string[];
  rel_has_preprint?: string[];
}

const PREPRINT_DOI = /^10\.(1101|48550|21203|2139|20944|31234|31219|31222|31235|36227|22541|26434|5281|32942|1002\/essoar|31730|33774|14293)\b/;
export const isPreprintDoi = (doi?: string): boolean => !!doi && PREPRINT_DOI.test(doi);

/** The stable identifier a result is cited by: DOI first, then PMID, arXiv ID. */
export function stableId(p: Paper): string {
  if (p.doi) return p.doi;
  if (p.pmid) return `PMID:${p.pmid}`;
  if (p.arxiv_id) return `arXiv:${p.arxiv_id}`;
  if (p.pmcid) return p.pmcid;
  return p.openalex_id ? `OpenAlex:${p.openalex_id}` : "";
}

export function idOf(p: Paper): string {
  if (p.doi) return `doi:${p.doi}`;
  if (p.pmid) return `pmid:${p.pmid}`;
  if (p.arxiv_id) return `arxiv:${p.arxiv_id}`;
  return `title:${normTitle(p.title)}`;
}

export function urlOf(p: Paper): string {
  if (p.doi) return `https://doi.org/${p.doi}`;
  if (p.pmid) return `https://pubmed.ncbi.nlm.nih.gov/${p.pmid}/`;
  if (p.arxiv_id) return `https://arxiv.org/abs/${p.arxiv_id}`;
  if (p.pmcid) return `https://europepmc.org/article/PMC/${p.pmcid}`;
  return p.openalex_id ? `https://openalex.org/${p.openalex_id}` : "";
}

/** Name parts of three letters or more, so "Mehra MR" and "Mandeep R. Mehra" share "mehra". */
const nameTokens = (a: string): string[] => a.split(/[\s,.]+/).map(normTitle).filter((t) => t.length >= 3);

function sameWork(a: Paper, b: Paper): boolean {
  if (a.doi && b.doi && a.doi === b.doi) return true;
  if (a.pmid && b.pmid && a.pmid === b.pmid) return true;
  if (a.arxiv_id && b.arxiv_id && a.arxiv_id === b.arxiv_id) return true;
  const rel = (x: Paper, y: Paper) => !!y.doi && ((x.rel_preprint_of ?? []).includes(y.doi) || (x.rel_has_preprint ?? []).includes(y.doi));
  if (rel(a, b) || rel(b, a)) return true;
  const ta = normTitle(a.title);
  if (ta.length < 20 || ta !== normTitle(b.title)) return false;
  if (a.year && b.year && Math.abs(a.year - b.year) > 3) return false;
  // same title: also need the same first author when both are known (titles like "Editorial" repeat)
  if (a.first_author && b.first_author) {
    const na = nameTokens(a.first_author), nb = nameTokens(b.first_author);
    if (na.length && nb.length && !na.some((t) => nb.includes(t))) return false;
  }
  return true;
}

function versionId(p: Paper): string {
  if (p.arxiv_id) return `arXiv:${p.arxiv_id}`;
  return stableId(p);
}

/** Folds b into a. When one is a preprint and the other is not, the published record leads. */
function fold(a: Paper, b: Paper): Paper {
  let lead = a, other = b;
  if (a.is_preprint && !b.is_preprint) [lead, other] = [b, a];
  const m: Paper = { ...lead };
  m.found_in = [...new Set([...lead.found_in, ...other.found_in])];
  for (const k of ["year", "venue", "study_type", "pmid", "pmcid", "openalex_id", "first_author", "abstract", "retraction_notice"] as const) {
    if (m[k] == null && other[k] != null) (m as any)[k] = other[k];
  }
  if (!m.doi && other.doi && !other.is_preprint) m.doi = other.doi;
  if (lead.is_preprint === other.is_preprint) {
    if (!m.doi && other.doi) m.doi = other.doi;
    if (!m.arxiv_id && other.arxiv_id) m.arxiv_id = other.arxiv_id;
  }
  if (!m.is_preprint && other.is_preprint) {
    const vid = versionId(other);
    const ids = [...(lead.preprint_versions ?? []), ...(other.preprint_versions ?? [])];
    if (vid && vid !== stableId(m)) ids.push(vid);
    if (ids.length) m.preprint_versions = [...new Set(ids)];
    if (other.arxiv_id && !m.arxiv_id) m.arxiv_id = other.arxiv_id;
  } else if (other.preprint_versions) {
    m.preprint_versions = [...new Set([...(m.preprint_versions ?? []), ...other.preprint_versions])];
  }
  if (m.preprint_versions) m.preprint_versions = m.preprint_versions.filter((v) => v !== stableId(m));
  if (m.preprint_versions?.length === 0) delete m.preprint_versions;
  m.crossref_checked = a.crossref_checked || b.crossref_checked || undefined;
  m.retracted = a.retracted || b.retracted;
  m.retraction_sources = [...new Set([...a.retraction_sources, ...b.retraction_sources])];
  m.expression_of_concern = a.expression_of_concern || b.expression_of_concern || undefined;
  m.rel_preprint_of = [...new Set([...(a.rel_preprint_of ?? []), ...(b.rel_preprint_of ?? [])])];
  m.rel_has_preprint = [...new Set([...(a.rel_has_preprint ?? []), ...(b.rel_has_preprint ?? [])])];
  if (m.published_version && m.published_version === m.doi) delete m.published_version;
  return m;
}

/** Collapses records of the same work (same identifier, a Crossref preprint relation, or the same title and first author), keeping list order. */
export function dedupe(list: Paper[]): { papers: Paper[]; merged: number } {
  const out: Paper[] = [];
  let merged = 0;
  for (const p of list) {
    const i = out.findIndex((q) => sameWork(q, p));
    if (i < 0) out.push(p);
    else {
      out[i] = fold(out[i]!, p);
      merged++;
    }
  }
  return { papers: out, merged };
}

/** Normalises a list of DOIs from a Crossref relation block. */
export const relDois = (arr: unknown): string[] =>
  (Array.isArray(arr) ? arr : []).filter((r: any) => r?.["id-type"] === "doi").map((r: any) => normDoi(r.id)).filter((d): d is string => !!d);
