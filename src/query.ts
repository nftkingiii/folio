// Reads a free-text request into what the sources can search for: identifiers, a year window,
// whether it is biomedical or about clinical trials, and the remaining search terms.

import { HttpError } from "./core.ts";

export interface Parsed {
  raw: string;
  /** Search terms with filler words removed; never empty for a topic search. */
  terms: string[];
  doi?: string;
  pmid?: string;
  ncts: string[];
  arxiv?: string;
  yearFrom?: number;
  yearTo?: number;
  /** How the year window was read from the text, quoted back in the scope. */
  yearNote?: string;
  biomedical: boolean;
  trial: boolean;
  phase?: string;
  trialStatus?: string;
  /** "as of YYYY-MM-DD" for a trial status question. */
  asOf?: string;
}

const STOP = new Set(
  (
    "a an the of on in into for to about and or with without by from at as vs versus " +
    "what which who whom whose how why when where does do did is are was were be been being has have had can could should would will " +
    "find search show list give get me my us our please any some most more best top key important main " +
    "paper papers article articles publication publications literature work works research evidence " +
    "recent recently latest new newest current published since after before between until during year years last past " +
    "there their them this that these those it its than then also just"
  ).split(" "),
);

// Words that mark a biomedical question. Prefixes match the start of a word.
const BIO =
  /\b(patient|clinic|disease|cancer|tumou?r|oncolog|carcinom|leuk|lymphom|therap|drug|pharm|dose|dosing|placebo|randomi[sz]|trial|cohort|epidemiolog|mortality|morbidity|covid|sars|coronavirus|virus|viral|vaccin|infect|bacteri|antibiot|antimicrob|sepsis|hiv|malaria|tubercul|diabet|insulin|obes|cardi|heart|stroke|hypertens|blood|alzheimer|dementia|parkinson|depress|anxiety|schizo|psychiatr|autism|adhd|health|medic|hospital|surg|nurs|pregnan|neonat|pediatr|paediatr|gene|genom|genetic|crispr|protein|enzyme|cell|stem|mice|mouse|murine|rat|rats|immun|antibod|inflamm|arthritis|asthma|copd|lung|liver|kidney|renal|hepat|skin|derma|ophthalm|retina|dental|oral|bone|fracture|osteopor|pain|opioid|anesth|anaesth|radiolog|radiograph|radiother|imaging|mri|tomograph|ultrasound|x-ray|mammogra|biopsy|diagnos|prognos|symptom|syndrome|disorder|metformin|statin|aspirin|semaglutide|glp-1|ivermectin|hydroxychloroquine|chemotherap|immunotherap|microbiome|nutrition|diet|smoking|alcohol|exercise|sleep|mental|suicide|vaping|neurolog|neuron|neurodegener|neurosurg|brain|cogniti|ageing|aging|frailty|rehabilit|physiother|toxic|carcino|steroid|hormone|thyroid|estrogen|testosterone|menopaus|fertility|ivf|contracep)/i;

// Words that mark physical, computing or engineering science; a query is biomedical only when it has more biomedical words.
const SCI =
  /\b(solar|photovolt|transformer|neural network|deep learning|machine learning|language model|llm|reinforcement learning|algorithm|quantum|graphene|semiconductor|battery|batteries|lithium|catalys|galax|cosmolog|astro|black hole|robot|software|compiler|cryptograph|blockchain|materials?|alloy|polymer|concrete|fluid|turbulen|climate|ocean|seismic|geolog|optic|laser|photonic|superconduct|plasma|nuclear fusion|fuel cell|wind turbine|circuit|antenna|wireless|5g|network|graph|economic|finance)/gi;

const count = (re: RegExp, s: string): number => (s.match(new RegExp(re.source, "gi")) ?? []).length;

const TRIAL = /\b(trials?|nct\d{8}|randomi[sz]ed controlled|rct|phase\s*(?:[1-4]|i{1,3}v?|iv)\b|recruiting)/i;

const ROMAN: Record<string, string> = { i: "1", ii: "2", iii: "3", iv: "4" };
const STATUS: Record<string, string> = {
  recruiting: "RECRUITING",
  "not yet recruiting": "NOT_YET_RECRUITING",
  completed: "COMPLETED",
  terminated: "TERMINATED",
  withdrawn: "WITHDRAWN",
  suspended: "SUSPENDED",
  "active, not recruiting": "ACTIVE_NOT_RECRUITING",
  ongoing: "ACTIVE_NOT_RECRUITING",
};
const TRIAL_FILLER = new Set(
  "clinical trial trials study studies registered registry registration phase recruiting completed terminated withdrawn suspended ongoing active nct rct randomized randomised controlled".split(" "),
);

export function parseQuery(input: string, nowMs: number): Parsed {
  const raw = (input ?? "").replace(/\s+/g, " ").trim();
  if (!raw) throw new HttpError(400, "missing_query", { detail: "give a topic or question in query" });
  let text = raw;
  const thisYear = new Date(nowMs).getUTCFullYear();
  const out: Parsed = { raw, terms: [], ncts: [], biomedical: false, trial: false };

  const doi = /\b(10\.\d{4,9}\/[^\s"<>]+)/i.exec(text);
  if (doi) {
    out.doi = doi[1]!.replace(/[.,;:?!`'*\]}]+$/, "").replace(/\)$/, (m) => (doi[1]!.includes("(") ? m : "")).toLowerCase();
    text = text.replace(doi[0], " ");
  }
  const pmid = /\bPMID\s*[:#]?\s*(\d{1,9})\b/i.exec(text) ?? /pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,9})/i.exec(text);
  if (pmid) {
    out.pmid = pmid[1]!;
    text = text.replace(pmid[0], " ");
  }
  const ncts = text.match(/\bNCT\d{8}\b/gi);
  if (ncts) {
    out.ncts = [...new Set(ncts.map((n) => n.toUpperCase()))];
    text = text.replace(/\bNCT\d{8}\b/gi, " ");
  }
  const ax = /(?:arxiv(?:\.org\/abs\/)?\s*[:/]?\s*)(\d{4}\.\d{4,5})(?:v\d+)?/i.exec(text);
  if (ax) {
    out.arxiv = ax[1]!;
    text = text.replace(ax[0], " ");
  }

  // year window
  let m: RegExpExecArray | null;
  if ((m = /\b(?:between|from)\s+((?:19|20)\d\d)\s+(?:and|to|-)\s+((?:19|20)\d\d)\b/i.exec(text)) || (m = /\b((?:19|20)\d\d)\s*(?:-|–|to)\s*((?:19|20)\d\d)\b/.exec(text))) {
    out.yearFrom = Math.min(+m[1]!, +m[2]!);
    out.yearTo = Math.max(+m[1]!, +m[2]!);
    out.yearNote = `published ${out.yearFrom}-${out.yearTo}`;
    text = text.replace(m[0], " ");
  } else if ((m = /\b(?:since|after|from)\s+((?:19|20)\d\d)\b/i.exec(text))) {
    out.yearFrom = +m[1]! + (/after/i.test(m[0]) ? 1 : 0);
    out.yearNote = `published ${out.yearFrom} or later`;
    text = text.replace(m[0], " ");
  } else if ((m = /\bbefore\s+((?:19|20)\d\d)\b/i.exec(text))) {
    out.yearTo = +m[1]! - 1;
    out.yearNote = `published ${out.yearTo} or earlier`;
    text = text.replace(m[0], " ");
  } else if ((m = /\b(?:in|during|from)\s+((?:19|20)\d\d)\b/i.exec(text))) {
    out.yearFrom = out.yearTo = +m[1]!;
    out.yearNote = `published in ${out.yearFrom}`;
    text = text.replace(m[0], " ");
  } else if ((m = /\b(?:last|past)\s+(\d{1,2}|two|three|five|ten)\s+years\b/i.exec(text))) {
    const n = Number(m[1]) || { two: 2, three: 3, five: 5, ten: 10 }[m[1]!.toLowerCase() as "two"]!;
    out.yearFrom = thisYear - n + 1;
    out.yearNote = `published ${out.yearFrom}-${thisYear} (last ${n} years)`;
    text = text.replace(m[0], " ");
  } else if (/\b(recent|recently|latest|newest)\b/i.test(text)) {
    out.yearFrom = thisYear - 4;
    out.yearNote = `"recent" read as published ${out.yearFrom}-${thisYear}`;
  }

  const asOf = /\bas of\s+((?:19|20)\d\d-\d\d-\d\d)\b/i.exec(text);
  if (asOf) {
    out.asOf = asOf[1]!;
    text = text.replace(asOf[0], " ");
  }
  out.trial = TRIAL.test(raw) || out.ncts.length > 0;
  const bio = count(BIO, raw);
  out.biomedical = out.trial || !!out.pmid || (bio > 0 && bio >= count(SCI, raw));
  const ph = /\bphase\s*([1-4]|iv|i{1,3})\b/i.exec(raw);
  if (ph) out.phase = ROMAN[ph[1]!.toLowerCase()] ?? ph[1]!;
  for (const [k, v] of Object.entries(STATUS)) if (new RegExp(`\\b${k}\\b`, "i").test(raw) && /trial|stud/i.test(raw)) out.trialStatus ??= v;
  if (/not yet recruiting/i.test(raw)) out.trialStatus = "NOT_YET_RECRUITING";

  const words = text
    .replace(/[“”"]/g, " ")
    .replace(/[^\p{L}\p{N}\-+'.]+/gu, " ")
    .split(" ")
    .map((w) => w.replace(/^[-'.]+|[-'.]+$/g, ""))
    .filter((w) => w && !STOP.has(w.toLowerCase()) && !/^(19|20)\d\d$/.test(w));
  out.terms = [...new Set(words)].slice(0, 12);
  return out;
}

/** Terms for the ClinicalTrials.gov term search: the topic without trial-registry words. */
export const trialTerms = (p: Parsed): string[] => p.terms.filter((t) => !TRIAL_FILLER.has(t.toLowerCase()) && !/^(i{1,3}|iv|[1-4])$/i.test(t));
