// One client per public source. Each returns plain Papers (or Trials) and throws HttpError when the source fails,
// so the caller can say which sources answered. No source needs a key; no personal contact detail is sent.

import { cleanTitle, fetchJson, fetchText, HttpError, normDoi, type Ctx } from "./core.ts";
import { isPreprintDoi, relDois, type Paper } from "./paper.ts";

export interface Hits {
  total: number;
  papers: Paper[];
}

export interface Window {
  yearFrom?: number;
  yearTo?: number;
}

const clean = (t: string): string =>
  t
    .toLowerCase()
    .replace(/[:()[\]{}"^~*?\\/!]/g, " ")
    .trim();

const fail = (source: string, status?: number): never => {
  throw new HttpError(502, "source_failed", { source, ...(status ? { upstream_status: status } : {}) });
};

// ---------- study type ----------

const TYPE_ORDER: [RegExp, string][] = [
  [/^retraction of publication$/i, "retraction notice"],
  [/^retracted publication$/i, ""],
  [/meta-analysis/i, "meta-analysis"],
  [/systematic review/i, "systematic review"],
  [/randomized controlled trial/i, "randomized controlled trial"],
  [/clinical trial, phase iv/i, "clinical trial (phase 4)"],
  [/clinical trial, phase iii/i, "clinical trial (phase 3)"],
  [/clinical trial, phase ii$/i, "clinical trial (phase 2)"],
  [/clinical trial, phase i$/i, "clinical trial (phase 1)"],
  [/clinical trial/i, "clinical trial"],
  [/observational study/i, "observational study"],
  [/case reports?/i, "case report"],
  [/guideline/i, "guideline"],
  [/^review$|review-article/i, "review"],
  [/editorial/i, "editorial"],
  [/^letter$/i, "letter"],
  [/^comment$/i, "comment"],
  [/preprint/i, "preprint"],
  [/journal article|research-article/i, "journal article"],
];

export function studyTypeOf(pubTypes: string[]): string | undefined {
  for (const [re, label] of TYPE_ORDER) if (label && pubTypes.some((t) => re.test(t))) return label;
  return undefined;
}

const doiIn = (s: unknown): string | undefined => normDoi(/doi:\s*(10\.\S+)/i.exec(String(s ?? ""))?.[1]);

const stripTags = (s: unknown): string | undefined => {
  const t = String(s ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return t || undefined;
};

// ---------- Europe PMC ----------

const EPMC = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";

export function epmcPaper(r: any): Paper {
  const types: string[] = r?.pubTypeList?.pubType ?? [];
  const cc: any[] = r?.commentCorrectionList?.commentCorrection ?? [];
  const retractionIn = cc.find((c) => /^retraction in$/i.test(c?.type));
  const retracted = types.some((t) => /^retracted publication$/i.test(t)) || !!retractionIn;
  const preprint = r?.source === "PPR" || types.some((t) => /^preprint$/i.test(t));
  const p: Paper = {
    title: cleanTitle(r?.title),
    year: Number(r?.pubYear) || undefined,
    venue: r?.journalInfo?.journal?.title ?? r?.bookOrReportDetails?.publisher ?? undefined,
    study_type: preprint ? "preprint" : studyTypeOf(types),
    doi: normDoi(r?.doi),
    pmid: r?.pmid ?? undefined,
    pmcid: r?.pmcid ?? undefined,
    found_in: ["europepmc"],
    is_preprint: preprint,
    retracted,
    retraction_sources: retracted ? ["europepmc"] : [],
    first_author: r?.authorList?.author?.[0]?.lastName ?? String(r?.authorString ?? "").split(",")[0]?.trim() ?? undefined,
    abstract: stripTags(r?.abstractText),
  };
  if (retractionIn) p.retraction_notice = doiIn(retractionIn.reference) ?? (retractionIn.id ? `PMID:${retractionIn.id}` : undefined);
  if (cc.some((c) => /^expression of concern in$/i.test(c?.type))) p.expression_of_concern = true;
  if (!p.first_author) delete p.first_author;
  return p;
}

export async function europePmc(ctx: Ctx, terms: string[], w: Window, opts: { size: number; relaxed?: boolean; extra?: string; exact?: string }): Promise<Hits> {
  let q = opts.exact ?? terms.map(clean).filter(Boolean).join(opts.relaxed ? " OR " : " ");
  if (opts.relaxed && !opts.exact) q = `(${q})`;
  if (w.yearFrom || w.yearTo) q += ` AND PUB_YEAR:[${w.yearFrom ?? 1800} TO ${w.yearTo ?? 2100}]`;
  if (opts.extra) q += ` AND ${opts.extra}`;
  const url = `${EPMC}?query=${encodeURIComponent(q)}&format=json&resultType=core&pageSize=${opts.size}`;
  const r = await fetchJson(ctx, url).catch(() => fail("europepmc"));
  if (r.status !== 200 || !r.json || !Array.isArray(r.json?.resultList?.result)) fail("europepmc", r.status);
  return { total: Number(r.json.hitCount) || 0, papers: r.json.resultList.result.map(epmcPaper).filter((p: Paper) => p.title) };
}

// ---------- PubMed (NCBI E-utilities) ----------

const EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

export async function pubmedSearch(ctx: Ctx, terms: string[], w: Window, size: number): Promise<{ total: number; ids: string[] }> {
  let url = `${EUTILS}/esearch.fcgi?db=pubmed&term=${encodeURIComponent(terms.map(clean).join(" "))}&retmode=json&retmax=${size}&sort=relevance&tool=folio`;
  if (w.yearFrom || w.yearTo) url += `&datetype=pdat&mindate=${w.yearFrom ?? 1800}&maxdate=${w.yearTo ?? 2100}`;
  const r = await fetchJson(ctx, url).catch(() => fail("pubmed"));
  const res = r.json?.esearchresult;
  if (r.status !== 200 || !res || res.ERROR) fail("pubmed", r.status);
  return { total: Number(res.count) || 0, ids: Array.isArray(res.idlist) ? res.idlist : [] };
}

export async function pubmedSummaries(ctx: Ctx, ids: string[]): Promise<Paper[]> {
  if (!ids.length) return [];
  const r = await fetchJson(ctx, `${EUTILS}/esummary.fcgi?db=pubmed&id=${ids.join(",")}&retmode=json&tool=folio`).catch(() => fail("pubmed"));
  const res = r.json?.result;
  if (r.status !== 200 || !res) fail("pubmed", r.status);
  return ids
    .map((id) => res[id])
    .filter((s: any) => s && s.title)
    .map((s: any): Paper => {
      const types: string[] = Array.isArray(s.pubtype) ? s.pubtype : [];
      const aid = (t: string) => (s.articleids ?? []).find((a: any) => a.idtype === t)?.value;
      const refs: any[] = Array.isArray(s.references) ? s.references : [];
      const retr = refs.find((x) => /^retraction in$/i.test(x?.reftype));
      const retracted = types.some((t) => /^retracted publication$/i.test(t)) || !!retr;
      const p: Paper = {
        title: cleanTitle(s.title),
        year: Number(/\d{4}/.exec(String(s.pubdate ?? s.sortpubdate ?? ""))?.[0]) || undefined,
        venue: s.fulljournalname || s.source || undefined,
        study_type: studyTypeOf(types),
        doi: normDoi(aid("doi")),
        pmid: String(s.uid),
        pmcid: aid("pmc") || undefined,
        found_in: ["pubmed"],
        is_preprint: types.some((t) => /preprint/i.test(t)),
        retracted,
        retraction_sources: retracted ? ["pubmed"] : [],
        first_author: s.authors?.[0]?.name || undefined,
      };
      if (retr) p.retraction_notice = doiIn(retr.refsource) ?? (retr.pmid ? `PMID:${retr.pmid}` : undefined);
      if (refs.some((x) => /^expression of concern in$/i.test(x?.reftype))) p.expression_of_concern = true;
      return p;
    });
}

// ---------- OpenAlex ----------

const OPENALEX = "https://api.openalex.org/works";
const OA_SELECT = "id,doi,display_name,publication_year,type,is_retracted,primary_location,ids,authorships";

export function openAlexPaper(r: any, withAbstract = false): Paper {
  const ids = r?.ids ?? {};
  const type: string = r?.type ?? "";
  const p: Paper = {
    title: cleanTitle(r?.display_name ?? r?.title),
    year: Number(r?.publication_year) || undefined,
    venue: r?.primary_location?.source?.display_name ?? undefined,
    study_type: type ? type.replace(/-/g, " ") : undefined,
    doi: normDoi(r?.doi),
    pmid: /(\d+)\/?$/.exec(String(ids.pmid ?? ""))?.[1],
    pmcid: ids.pmcid ? `PMC${/(\d+)\/?$/.exec(String(ids.pmcid))?.[1]}` : undefined,
    arxiv_id: /abs\/(.+?)(v\d+)?$/.exec(String(ids.arxiv ?? ""))?.[1],
    openalex_id: /(W\d+)$/.exec(String(r?.id ?? ""))?.[1],
    found_in: ["openalex"],
    is_preprint: type === "preprint",
    retracted: r?.is_retracted === true,
    retraction_sources: r?.is_retracted === true ? ["openalex"] : [],
    first_author: r?.authorships?.[0]?.author?.display_name ?? undefined,
  };
  if (withAbstract && r?.abstract_inverted_index) {
    const words: string[] = [];
    for (const [word, pos] of Object.entries(r.abstract_inverted_index as Record<string, number[]>)) for (const i of pos) words[i] = word;
    p.abstract = words.filter(Boolean).join(" ");
  }
  for (const k of Object.keys(p) as (keyof Paper)[]) if (p[k] === undefined) delete p[k];
  return p;
}

export async function openAlex(ctx: Ctx, terms: string[], w: Window, opts: { size: number; relaxed?: boolean; filter?: string; abstracts?: boolean }): Promise<Hits> {
  const q = terms.map(clean).filter(Boolean).join(opts.relaxed ? " OR " : " ");
  const filters: string[] = [];
  if (w.yearFrom || w.yearTo) filters.push(`publication_year:${w.yearFrom ?? 1800}-${w.yearTo ?? 2100}`);
  if (opts.filter) filters.push(opts.filter);
  const select = OA_SELECT + (opts.abstracts ? ",abstract_inverted_index" : "");
  const url = `${OPENALEX}?search=${encodeURIComponent(q)}&per_page=${opts.size}${filters.length ? `&filter=${encodeURIComponent(filters.join(","))}` : ""}&select=${select}`;
  const r = await fetchJson(ctx, url).catch(() => fail("openalex"));
  if (r.status !== 200 || !Array.isArray(r.json?.results)) fail("openalex", r.status);
  return { total: Number(r.json.meta?.count) || 0, papers: r.json.results.map((x: any) => openAlexPaper(x, opts.abstracts)).filter((p: Paper) => p.title) };
}

export async function openAlexByDoi(ctx: Ctx, doi: string): Promise<Paper | undefined> {
  const r = await fetchJson(ctx, `${OPENALEX}/doi:${encodeURIComponent(doi)}?select=${OA_SELECT}`).catch(() => fail("openalex"));
  if (r.status === 404) return undefined;
  if (r.status !== 200 || !r.json) fail("openalex", r.status);
  return openAlexPaper(r.json);
}

// ---------- Crossref ----------

const CROSSREF = "https://api.crossref.org/works";
const CR_SELECT = "DOI,title,type,issued,container-title,author,updated-by,update-to,relation";

export interface CrossrefFacts {
  doi: string;
  retracted: boolean;
  retraction_sources: string[];
  retraction_notice?: string;
  expression_of_concern: boolean;
  /** This record is itself a retraction notice (its update-to points at a retracted work). */
  is_notice: boolean;
  preprint_of: string[];
  has_preprint: string[];
}

const RETRACT = /^(retraction|withdrawal|removal)$/;

export function crossrefFacts(item: any): CrossrefFacts {
  const doi = normDoi(item?.DOI) ?? "";
  const by: any[] = Array.isArray(item?.["updated-by"]) ? item["updated-by"] : [];
  const to: any[] = Array.isArray(item?.["update-to"]) ? item["update-to"] : [];
  const retr = by.filter((u) => RETRACT.test(String(u?.type)));
  const title = String(item?.title?.[0] ?? "");
  // Some publishers deposit update-to on the retracted article itself; a notice is a record whose title says so and that nothing retracts.
  const isNotice = !retr.length && to.some((u) => RETRACT.test(String(u?.type)) && normDoi(u?.DOI) !== doi) && /^(retraction|retracted|notice of retraction|withdrawal)/i.test(title);
  const preferred = retr.find((u) => u?.source === "retraction-watch") ?? retr[0];
  return {
    doi,
    retracted: retr.length > 0,
    retraction_sources: [...new Set(retr.map((u) => `crossref:${u?.source ?? "publisher"}`))],
    retraction_notice: preferred ? normDoi(preferred.DOI) : undefined,
    expression_of_concern: by.some((u) => u?.type === "expression_of_concern"),
    is_notice: isNotice,
    preprint_of: relDois(item?.relation?.["is-preprint-of"]),
    has_preprint: relDois(item?.relation?.["has-preprint"]),
  };
}

/** Retraction, correction and version facts for up to 40 DOIs in one Crossref call. */
export async function crossrefCheck(ctx: Ctx, dois: string[]): Promise<Map<string, CrossrefFacts>> {
  const list = [...new Set(dois.filter((d) => d && !d.includes(",")))].slice(0, 40);
  const out = new Map<string, CrossrefFacts>();
  if (!list.length) return out;
  const filter = list.map((d) => `doi:${d}`).join(",");
  const r = await fetchJson(ctx, `${CROSSREF}?filter=${encodeURIComponent(filter)}&rows=${list.length * 2}&select=${CR_SELECT}`).catch(() => fail("crossref"));
  if (r.status !== 200 || !Array.isArray(r.json?.message?.items)) fail("crossref", r.status);
  for (const it of r.json.message.items) {
    const f = crossrefFacts(it);
    if (f.doi) out.set(f.doi, f);
  }
  return out;
}

export function crossrefPaper(it: any): Paper {
  const f = crossrefFacts(it);
  const type = String(it?.type ?? "");
  const a = it?.author?.[0];
  const p: Paper = {
    title: cleanTitle(it?.title?.[0]),
    year: Number(it?.issued?.["date-parts"]?.[0]?.[0]) || undefined,
    venue: it?.["container-title"]?.[0] ?? undefined,
    study_type: f.is_notice ? "retraction notice" : type === "posted-content" ? "preprint" : type.replace(/-/g, " ") || undefined,
    doi: f.doi || undefined,
    found_in: ["crossref"],
    is_preprint: type === "posted-content" || isPreprintDoi(f.doi),
    retracted: f.retracted,
    retraction_sources: f.retraction_sources,
    retraction_notice: f.retraction_notice,
    expression_of_concern: f.expression_of_concern || undefined,
    first_author: a ? [a.given, a.family].filter(Boolean).join(" ") || a.name : undefined,
    rel_preprint_of: f.preprint_of,
    rel_has_preprint: f.has_preprint,
  };
  for (const k of Object.keys(p) as (keyof Paper)[]) if (p[k] === undefined) delete p[k];
  return p;
}

export async function crossrefSearch(ctx: Ctx, terms: string[], w: Window, size: number): Promise<Hits> {
  const filters: string[] = [];
  if (w.yearFrom) filters.push(`from-pub-date:${w.yearFrom}`);
  if (w.yearTo) filters.push(`until-pub-date:${w.yearTo}-12-31`);
  const url = `${CROSSREF}?query.bibliographic=${encodeURIComponent(terms.join(" "))}&rows=${size}${filters.length ? `&filter=${filters.join(",")}` : ""}&select=${CR_SELECT}`;
  const r = await fetchJson(ctx, url).catch(() => fail("crossref"));
  if (r.status !== 200 || !Array.isArray(r.json?.message?.items)) fail("crossref", r.status);
  return { total: Number(r.json.message["total-results"]) || 0, papers: r.json.message.items.map(crossrefPaper).filter((p: Paper) => p.title) };
}

export async function crossrefByDoi(ctx: Ctx, doi: string): Promise<Paper | undefined> {
  const r = await fetchJson(ctx, `${CROSSREF}/${encodeURIComponent(doi)}`).catch(() => fail("crossref"));
  if (r.status === 404) return undefined;
  if (r.status !== 200 || !r.json?.message) fail("crossref", r.status);
  return crossrefPaper(r.json.message);
}

// ---------- arXiv ----------

const ARXIV = "https://export.arxiv.org/api/query";
const ARXIV_GAP_MS = 3000; // arXiv asks for one request every three seconds
const arxivNext = new WeakMap<Ctx, number>();

const xmlText = (s: string): string =>
  s
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

export function parseArxiv(xml: string): Hits {
  const total = Number(/<opensearch:totalResults[^>]*>(\d+)</.exec(xml)?.[1] ?? NaN);
  const papers: Paper[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1]!;
    const tag = (t: string) => {
      const x = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(e);
      return x ? xmlText(x[1]!) : undefined;
    };
    const id = /abs\/(.+?)(v\d+)?$/.exec(tag("id") ?? "")?.[1];
    const title = tag("title");
    if (!id || !title || /^Error$/i.test(title)) continue;
    const pubDoi = normDoi(tag("arxiv:doi"));
    const p: Paper = {
      title: cleanTitle(title),
      year: Number((tag("published") ?? "").slice(0, 4)) || undefined,
      venue: "arXiv",
      study_type: "preprint",
      doi: `10.48550/arxiv.${id.toLowerCase()}`,
      arxiv_id: id,
      found_in: ["arxiv"],
      is_preprint: true,
      retracted: false,
      retraction_sources: [],
      first_author: /<author>\s*<name>([^<]+)<\/name>/.exec(e)?.[1]?.trim(),
      abstract: tag("summary"),
    };
    if (pubDoi) {
      p.published_version = pubDoi;
      p.rel_preprint_of = [pubDoi];
    }
    if (!p.first_author) delete p.first_author;
    papers.push(p);
  }
  if (!Number.isFinite(total)) fail("arxiv");
  return { total, papers };
}

async function arxivGet(ctx: Ctx, url: string): Promise<string> {
  const now = ctx.now();
  const slot = Math.max(now, arxivNext.get(ctx) ?? 0);
  if (slot - now > 2 * ARXIV_GAP_MS) throw new HttpError(503, "source_failed", { source: "arxiv", detail: "busy" });
  arxivNext.set(ctx, slot + ARXIV_GAP_MS);
  if (slot > now) await ctx.sleep(slot - now);
  const r = await fetchText(ctx, url).catch(() => fail("arxiv"));
  if (r.status !== 200) fail("arxiv", r.status);
  return r.text;
}

export async function arxiv(ctx: Ctx, terms: string[], w: Window, opts: { size: number; relaxed?: boolean }): Promise<Hits> {
  const t = terms.map(clean).filter(Boolean).map((x) => (/^[a-z0-9]+$/.test(x) ? `all:${x}` : `all:"${x}"`));
  let q = t.join(opts.relaxed ? " OR " : " AND ");
  if (opts.relaxed) q = `(${q})`;
  if (w.yearFrom || w.yearTo) q += ` AND submittedDate:[${w.yearFrom ?? 1991}01010000 TO ${w.yearTo ?? 2100}12312359]`;
  return parseArxiv(await arxivGet(ctx, `${ARXIV}?search_query=${encodeURIComponent(q)}&start=0&max_results=${opts.size}&sortBy=relevance`));
}

export async function arxivById(ctx: Ctx, id: string): Promise<Paper | undefined> {
  return parseArxiv(await arxivGet(ctx, `${ARXIV}?id_list=${encodeURIComponent(id)}`)).papers[0];
}

// ---------- ClinicalTrials.gov v2 ----------

const CTGOV = "https://clinicaltrials.gov/api/v2";
const CT_FIELDS =
  "NCTId,BriefTitle,OverallStatus,LastKnownStatus,WhyStopped,StatusVerifiedDate,LastUpdatePostDate,StartDate,PrimaryCompletionDate,Phase,StudyType,LeadSponsorName,EnrollmentCount,Condition,LocationFacility,LocationCity,LocationCountry";

export interface Trial {
  nct_id: string;
  title: string;
  phase: string;
  status: string;
  status_verified?: string;
  last_update_posted?: string;
  last_known_status?: string;
  why_stopped?: string;
  status_note?: string;
  study_type?: string;
  sponsor?: string;
  enrollment?: number;
  conditions?: string[];
  start_date?: string;
  primary_completion_date?: string;
  /** Set only when the request said "as of <date>". */
  status_requested_as_of?: string;
  status_at_requested_date?: string;
  status_at_requested_date_note?: string;
  location_count: number;
  countries: string[];
  locations: { facility?: string; city?: string; country?: string }[];
  url: string;
}

const PHASE: Record<string, string> = { EARLY_PHASE1: "Early phase 1", PHASE1: "Phase 1", PHASE2: "Phase 2", PHASE3: "Phase 3", PHASE4: "Phase 4", NA: "Not applicable" };
export const statusWords = (s?: string): string => String(s ?? "").toLowerCase().replace(/_/g, " ");

export function trialOf(study: any): Trial {
  const p = study?.protocolSection ?? {};
  const s = p.statusModule ?? {};
  const locs: any[] = p.contactsLocationsModule?.locations ?? [];
  const phases: string[] = p.designModule?.phases ?? [];
  const nct = String(p.identificationModule?.nctId ?? "");
  const t: Trial = {
    nct_id: nct,
    title: cleanTitle(p.identificationModule?.briefTitle),
    phase: phases.length ? phases.map((x) => PHASE[x] ?? x).join("/") : "Not stated",
    status: statusWords(s.overallStatus) || "not stated",
    status_verified: s.statusVerifiedDate,
    last_update_posted: s.lastUpdatePostDateStruct?.date,
    study_type: p.designModule?.studyType ? statusWords(p.designModule.studyType) : undefined,
    sponsor: p.sponsorCollaboratorsModule?.leadSponsor?.name,
    enrollment: p.designModule?.enrollmentInfo?.count,
    conditions: p.conditionsModule?.conditions?.slice(0, 5),
    start_date: s.startDateStruct?.date,
    primary_completion_date: s.primaryCompletionDateStruct?.date,
    location_count: locs.length,
    countries: [...new Set(locs.map((l) => l?.country).filter(Boolean))].slice(0, 20) as string[],
    // facility, city and country only: contact names, phones and emails in the registration are never passed on
    locations: locs.slice(0, 5).map((l) => ({ facility: l?.facility, city: l?.city, country: l?.country })),
    url: `https://clinicaltrials.gov/study/${nct}`,
  };
  if (s.lastKnownStatus) t.last_known_status = statusWords(s.lastKnownStatus);
  if (s.whyStopped) t.why_stopped = String(s.whyStopped);
  if (s.overallStatus === "UNKNOWN") {
    t.status_note = `Status unknown: the sponsor has not verified it since ${s.statusVerifiedDate ?? "an unstated date"}${t.last_known_status ? `; it was last known to be ${t.last_known_status}` : ""}.`;
  } else if (/^(TERMINATED|WITHDRAWN|SUSPENDED)$/.test(s.overallStatus ?? "")) {
    t.status_note = `${t.status[0]!.toUpperCase()}${t.status.slice(1)}${t.why_stopped ? `; reason given: ${t.why_stopped}` : ", no reason given"}.`;
  }
  for (const k of Object.keys(t) as (keyof Trial)[]) if (t[k] === undefined) delete t[k];
  return t;
}

export async function trialsSearch(ctx: Ctx, terms: string[], opts: { size: number; phase?: string; status?: string }): Promise<{ total: number; trials: Trial[] }> {
  let url = `${CTGOV}/studies?query.term=${encodeURIComponent(terms.join(" "))}&pageSize=${opts.size}&countTotal=true&fields=${CT_FIELDS}`;
  if (opts.status) url += `&filter.overallStatus=${opts.status}`;
  if (opts.phase) url += `&filter.advanced=${encodeURIComponent(`AREA[Phase]PHASE${opts.phase}`)}`;
  const r = await fetchJson(ctx, url).catch(() => fail("clinicaltrials.gov"));
  if (r.status !== 200 || !Array.isArray(r.json?.studies)) fail("clinicaltrials.gov", r.status);
  return { total: Number(r.json.totalCount ?? r.json.studies.length) || 0, trials: r.json.studies.map(trialOf).filter((t: Trial) => t.nct_id) };
}

export async function trialById(ctx: Ctx, nct: string): Promise<Trial | undefined> {
  const r = await fetchJson(ctx, `${CTGOV}/studies/${nct}?fields=${CT_FIELDS}`).catch(() => fail("clinicaltrials.gov"));
  if (r.status === 404) return undefined;
  if (r.status !== 200 || !r.json?.protocolSection) fail("clinicaltrials.gov", r.status);
  return trialOf(r.json);
}

/** The date ClinicalTrials.gov's data was last refreshed: the "as of" for every status it reports. */
export async function trialsDataDate(ctx: Ctx): Promise<string | undefined> {
  const r = await fetchJson(ctx, `${CTGOV}/version`).catch(() => undefined);
  const ts = r?.json?.dataTimestamp;
  return typeof ts === "string" ? ts.slice(0, 10) : undefined;
}
