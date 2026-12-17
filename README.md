# Folio

Literature search for Telegraph that names its sources and refuses rather than guesses. TypeScript on Node 24, no API keys, no dependencies beyond `tsx`.

## Endpoints

| Path | Intent | Parameter | Scored fields |
|---|---|---|---|
| `GET /search` | `ACADEMIC_SEARCH_GENERAL` | `query` | `answer`, `paper_titles`, `dois`, `total_matches` (and `brief`) |
| `GET /research` | `RESEARCH_QUERY_GENERAL` | `question` | `answer`, `source_count`, `sources` (and `brief`) |

`FACT_CHECK_GENERAL` is deliberately not served: its verdict (True … False) would be a judgement, not something the records state.

Every reply carries `answer`, `confidence` and `reason`; `folio.yaml` maps the signal to those three fields. Field names follow the live intent schemas at `devnode.telegraphprotocol.com/engine/v1/intents/<ID>`.

`dois` is aligned with `paper_titles` and holds the DOI where a record has one, otherwise `PMID:…`, `arXiv:…` or the NCT ID. `total_matches` is the largest count among the sources searched (sources overlap, so they are not summed); `total_matches_counts` says which.

## What it does

- **Sources.** Biomedical questions: Europe PMC and PubMed (NCBI E-utilities), plus OpenAlex. General science: OpenAlex, Crossref, arXiv. Trial questions (`trial`, `NCT…`, `phase 3`, `recruiting`): ClinicalTrials.gov v2, with NCT ID, phase, status, sponsor verification date, update date, reason stopped and sites.
- **Identifier lookups.** A DOI, PMID, arXiv ID or NCT ID in the query returns that record; an unknown one is a 404, not a guess.
- **Retractions.** From Crossref `updated-by` (publisher and Retraction Watch notices, with the notice DOI), Europe PMC's retraction flag, PubMed's `Retracted Publication`, and OpenAlex `is_retracted`. Each result lists who flagged it (`retraction_flagged_by`) and which sources checked it (`retraction_checked_in`), so "not retracted" is only said of sources that read the record. Expressions of concern are shown too.
- **Versions.** A preprint and its journal version are one result when they share a DOI, PMID or arXiv ID, a Crossref preprint relation, or an identical title and first author. The journal version leads and lists `preprint_versions`.
- **Scope.** `scope`, `searched_on`, `sources_searched`, `sources_failed` and `year_window` ("since 2020", "between 2019 and 2023", "last 5 years") are in every reply. A source that fails is named; if none answer the reply is a 503.
- **Trial status as of a date.** ClinicalTrials.gov's public API gives only the current record (its history endpoint returns 403). "NCT… as of 2020-01-01" returns the status only if the record has not changed since that date; otherwise `status_at_requested_date` is `not available`. Contact names, phones and emails in registrations are never passed on.

## Limits

- Relevance ranking is each source's own, interleaved; there is no quality filter.
- Study type is what the source states (PubMed publication type, OpenAlex type); it is null when none does.
- Questions that are not about papers or trials get no results, not an answer from memory.
- Rate limits: the arXiv 3-second gap is observed; a 429 is retried once; the server allows 240 requests per minute per IP.
- A generic User-Agent is sent; no personal contact detail goes to any source.

## Run

```powershell
npm install
npm test
npm start          # PORT=8080, serves /search, /research, /health, /folio.yaml
```

Requests log one `req {json}` line each (route, query, status, ms, ip; no headers).

`folio.yaml` has no miner `id` yet; set it at registration. `base_url` is the testbench VM path.

## Live local checks (2026-12-17, server on port 8095, real sources)

| Request | Result |
|---|---|
| `/search?query=10.1016/S0140-6736(20)31180-6` | Retracted; flagged by Crossref (Retraction Watch and publisher), OpenAlex and Europe PMC; notice `10.1016/s0140-6736(20)31324-6`; PMID 32450107; confidence 0.97 |
| `/search?query=NCT04403646` | Terminated, Not applicable phase, reason "low rate of covid patients", 1 site in Argentina |
| `/search?query=NCT04321616 status as of 2020-01-01` | Status unknown, last known recruiting; status on 2020-01-01 not stated because the record changed on 2020-04-14 |
| `/search?query=arXiv:1706.03762` | One result: the NeurIPS paper, arXiv version folded in as `preprint_versions: ["arXiv:1706.03762"]` |
| `/search?query=zzqxv flurbnotaword wibblesnark` | 200, `total_matches` 0, empty lists, answer says nothing matched in OpenAlex, Crossref and arXiv |
| `/search?query=10.9999/doesnotexist.123456` | 404 `doi_not_found` |
| `/search?query=hydroxychloroquine covid-19 randomized trial` | Europe PMC, PubMed, OpenAlex, Crossref and ClinicalTrials.gov answered; a retracted paper flagged in the top results; withdrawn trials listed with their stated reasons |

Crossref returned a 429 once during a recording run when two requests overlapped; the retry now handles it, and a failure is reported in `sources_failed` rather than hidden.

## Tests

`npm test` replays real responses recorded by `npm run record` (`test/fixtures/recorded.json`), with no network: a retracted paper, a duplicate preprint, a query with no results, a trial with a changed status, plus trials beside papers, the research endpoint, refusals, query parsing and parser units.
