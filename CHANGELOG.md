# Changelog

Older entries: `docs/CHANGELOG-archive.md` (development-only, not published).

## 2026-12-09 11:40 — analysis: switchable response-similarity arms, for the oracle's threshold experiment

The 0.45 ratio threshold of `getServerResponseSimilarity` is the only calibrated number left in the oracle, and the paper had to either justify it or drop it. This adds the switch and the offline harness that answered the question; the default behaviour is unchanged.

- **Why**: a threshold the data cannot identify is a liability in the paper (a reviewer asks where 0.45 comes from, and the honest answer was RAPIDOR's own constructor). Before rewriting the oracle's description we had to know whether the arms decide anything on the captured data.
- **What changed**: `src/analysis/responseEvaluate.ts` gains `RESP_SIM_MODE` (`ratio`, the default and shipped behaviour, or `none`, which keeps the status/content-type match and drops the two ratio arms) and `RESP_SIM_AUDIT=1`, which prints every candidate reaching the arms with the ratios they computed. New `scripts/debug/respSimExperiment.ts` replays the HTTP detection path over an already-captured DB and dumps the findings as CSV; it runs with `offline: true`, so every forged response comes from `forged_requests` and a cache miss throws rather than hitting the network, and it refuses to run against `config.db.path`.
- **Measured effect**: run against a copy of `storage/crawler.db`, the two modes produce byte-identical finding sets (24 HTTP findings each: busuu 14, promova 9, getpronounce 1). Of the 120 candidates whose status and content-type matched their reference, **0** were ever rejected by the ratio arms; tightest observed body-size ratio 0.573 against the 0.45 bound, tightest shape ratio 1.000 over the 22 JSON pairs with a non-zero key count. Any bound in (0, 0.573] gives the same findings. `npx tsc --noEmit` clean, 412/412 tests pass. Nothing in the source DB was read-write or modified.
- **Note, unrelated to the threshold**: the replay with today's engine flags 24 HTTP findings while `vulnerabilities` holds 30 rows from the 2026-11-25 run. The 6 not reproduced are promova `courses.api.../steps/app3XAphYAQgyNJwg/73 -> {77,79,80,81,82,84}`, which today's engine does not generate at all, so the divergence is in candidate generation, upstream of the oracle; those rows predate `daf6d0f`. No TP moves (the same lessons are flagged through `promova.com/my-plan/...`).

## 2026-12-07 16:48 — safety: add the DB sanitizer used to build the public FigShare dataset

Adds the pure, PII-free transforms that turn `storage/crawler.db` into the publishable `crawler-public.db`, plus their unit tests. The CLI that embeds the operator's own identity literals (`scripts/sanitizeDb.ts`) stays gitignored; only the reusable module ships.

- **Why**: the dataset backing the paper must contain no operator identity/account/auth and must not expose readable paid server responses, while every HTTP-level finding must still reproduce from it unchanged.
- **What changed**: new `src/db/sanitize.ts` — `maskJsonBodyPreservingSignals` (walks JSON, keeps structure/keys/numbers/booleans/null/array-lengths, HMAC-masks every string leaf except the top-level control keys the detector reads: `error`/`success`/`ok`/`status`), `redactHeaderValues` (secret headers → `<redacted>`), `scrubIdentity` (literal + anchored-regex identity scrub, then standalone-JWT redaction), `tokenOfSameLength` (length-preserving, one hash per string). 14 unit tests in `test/sanitize.test.ts`.
- **Measured effect**: HTTP findings identical on the sanitized DB (busuu 14=14, promova 9=9, getpronounce 1=1 — same ids, swap values, segment positions, authz flags). Sanitized DB: 0 operator-name / email-localpart / real-JWT occurrences, `session_auth` dropped, 149,659 rows with redacted header values. Published artifact compresses 6.2 GB -> 124 MB (zstd -15).

## 2026-12-07 — chore: commit the react-instrumented build in use (58 -> 63), drop `.todo.md`

The repository carried extension build 58 while every recent crawl ran against the locally rebuilt 63, so a fresh clone would have instrumented React with a different build than the one the results came from.

- **Why**: the extension is loaded unpacked from `browser_extension/react-instrumented`, so whatever sits there IS the instrumentation. It has to match what produced the findings.
- **What changed**: the 11 build files + `manifest.json` committed as built (`1.0.0 (build 63)`, from extension revision `cd4989cbe9`); never edited here, only copied from its own repo. `.todo.md` (personal notes) removed and ignored.
- **Measured effect**: verified before committing by loading the unpacked build in Chromium — `window.__RAPIDOR__getLatestState` is a function in the page's MAIN world, the `background.js` service worker registers, no page errors, and every file the manifest references exists.

## 2026-12-07 — chore: dev-only artifacts untracked (`.claude/`, `.results/`, `docs/`)

The published repository should carry what is needed to install and run RAPIDOR; the detection logic's rationale belongs to the paper.

- **Why**: `.claude/` (agent instructions and the analysis invariants), `.results/` (the evaluation CSVs) and `docs/` (internal design notes: `analysis.md`, the changelog archive) are working material. Shipping them invites a reader to treat internal notes as the specification, when the paper is the reference.
- **What changed**: the three paths added to `.gitignore` and removed from the index with `git rm --cached` (the files stay on disk, so local work is unaffected). The README was already free of `docs/` links; this changelog's archive pointer is no longer a link, since the target is not in the published tree.
- **Measured effect**: nothing executable changed. No tracked source or test file references the untracked paths (checked `src/`, `scripts/`, `test/`, `README.md`).

## 2026-12-07 — fix: `install.sh` verified on a clean tree; the C++ toolchain is a hard requirement on Node 20

`install.sh` had only ever run on an already-installed tree, where `npm ci`, the Chromium download and the model prefetch were all no-ops. Re-ran it on a pristine copy of the repository (tracked files only, no `node_modules`, isolated `PLAYWRIGHT_BROWSERS_PATH`), which exposed a wrong claim in both the script and the README.

- **Why**: `better-sqlite3` 12.11.1 publishes prebuilt binaries for ABI 127/137/141/147 only (Node 22/24/25/26) — **none for ABI 115, i.e. the Node 20 we test on**. So `prebuild-install` always fails and the package is compiled from source: `build-essential` + `python3` are mandatory, not "only if it compiles from source" as both documents said. Without them the install died inside `node-gyp`, whose output buries the cause.
- **What changed**: on Node 20 a missing `python3`/`make`/`g++` now aborts in the prerequisites step with the `apt-get` line to run (on Node >= 22, where a prebuild exists, it stays a warning and npm decides); if npm fails anyway, the failure is diagnosed instead of surfacing raw. README's Requirements table marks the toolchain required and states why, and its disk figure is now the measured one (~3.5 GB: `node_modules` 2.6 GB including 1.7 GB of models, plus ~0.7 GB of browsers).
- **Measured effect**: on the clean copy `./install.sh` exits 0 — `better_sqlite3.node` compiled (2.2 MB), Chromium 1248 + headless shell downloaded, the two models fetched from scratch (1.7 GB), `.env` created. `npm run typecheck` passes there, as do `AnalysisStatsStore` + `ClickableExtractor` (23/23: the native module loads and Chromium starts). Re-running is idempotent. Both failure paths exercised with a doctored `PATH`: unsupported Node (v18) and missing toolchain each abort with their own message.

## 2026-12-07 — docs: README cut to the operator-facing half (278 -> 179 lines)

The README had grown into a second copy of the source tree: a per-module table, a design-rationale list, and a 30-row config table in which the detector's internal thresholds sat beside `startUrl`. For publication it should answer "how do I install and run this, and what will it write", and defer the rest.

- **Why**: an evaluator reads the README once, to run the tool. Internals belong where they are defined and justified (`src/config.ts`, `docs/analysis.md`, `.claude/rules/analysis.md`) — kept in one place, they cannot drift from the code, which the duplicated prose already had.
- **What changed**: removed `### Main Components` (a 20-row module table), `### Design Choices`, `### Analysing later, after the session expired` (a development-only re-auth workflow, not something a RAPIDOR user runs), and the top-level `## IDOR analysis` / `## Output` sections. `## How It Works` absorbed the useful half of those four: the identity-without-IDs and multi-tab notes, a paragraph on the analysis pipeline, and an `### Output` subsection on the single SQLite file plus the generated reports. `## Install` and the no-container rationale compressed from a 5-step list + 3 bullets to a paragraph each. `## Configuration` keeps 14 operator knobs out of ~30 and points at `src/config.ts`/`docs/analysis.md` for the detector internals. Also dropped the three links to `demo/README.md`, deleted because `demo/` is generated by `npm run build-demo`.
- **Measured effect**: documentation only, no behavioural change; `npm run typecheck` passes. Remaining internal anchors (`#configuration`, `#statistics`, referenced from `docs/analysis.md`) still resolve.

## 2026-12-07 — chore: one-command install, pinned environment, no container

Publication polish on the setup path. `npm install` alone was never enough to run RAPIDOR (three further steps were implicit), and nothing in the repo stated which environment the results were produced on — both are things an artifact evaluator hits in the first five minutes.

- **Why**: reduce the friction of re-running RAPIDOR without containerizing it. A container cannot make a *live* run reproducible (the targets are third-party production apps) and would get in the way of the manual login the authenticated crawl needs, so the decision was to pin and document the native environment instead. That rationale is now written down in the README (`### Why there is no container image`) rather than left implicit.
- **What changed**: new `install.sh` — Node version check, toolchain warning, `npm ci`/`npm install`, `npx playwright install chromium`, model prefetch, `.env` bootstrap, idempotent. New `scripts/prefetchModels.ts` (+ `npm run prefetch-models`) warms the two `@huggingface/transformers` caches (`all-MiniLM-L6-v2`, `bart-large-mnli`, ~2 GB) at install time instead of lazily mid-analysis. `package.json` gained `engines: node >=20 <23` (`better-sqlite3` is a native module, ABI-bound to the Node major). README: new `## Requirements` table (Ubuntu 24.04.5, Node 20.20.0, Chromium 156/Playwright 1.64.1, toolchain, ~3 GB disk) and `## Install`, and the old two-command Quick Start now only covers running.
- **Measured effect**: `./install.sh` completes on the existing checkout (exit 0) and `npm run typecheck` passes. The npm step deliberately uses `npm ci` only on a fresh tree: `npm ci` deletes `node_modules`, where the transformers cache lives, so on an existing checkout it would discard ~2 GB and re-download it. No behavioural change to the crawler or the analysis.

## 2026-11-27 15:55 — safety: an offline replay touches neither reports/ nor the collection DB

Two ways a *read-only* reproduction run could damage the collected evidence, both closed. Found while checking whether the offline replay can be generalized from busuu to the whole evaluation set: it can (30/30 HTTP findings re-derived), but each run was rewriting `reports/` and the export was reaching the source DB for writing.

- Why: `runDemo` runs the REAL pipeline, which rebuilds `reports/<site>/` from the DB it is pointed at — so a replay (HTTP subset only, by construction) deleted the committed client-routing report folders of every site it touched (promova lost 9). And `demoExport` `ATTACH`ed the source: an ATTACH inherits the connection's write flags (better-sqlite3 has no URI support, so `file:…?mode=ro` is not available), and simply closing it CHECKPOINTED `storage/crawler.db`'s WAL into the main file — no rows changed, but the collection DB's bytes did.
- What changed:
  - `AnalysisPipeline.writeReports` returns early when `options.offline`: an offline replay writes no reports at all (`reports/` mirrors the collection run, not a replay).
  - `demoExport` opens the source in its own `readonly` connection and streams each table row-at-a-time (`copyTable`, every column copied so `react_states.id` survives for `preindexed_values.state_id`). A readonly connection can neither write nor checkpoint.
  - New `test/demoExport.test.ts`: per-site copy + id preservation, and the invariant itself — with WAL frames pending on the source, an export leaves its main file and `-wal` byte-identical.
- Effect: offline replay unchanged in output (busuu 14/14, promova 15/15 with an untainted cache, getpronounce 1/1; the five client-routing-only sites 0 HTTP, as expected) and `git status -- reports/` now stays clean across replays. Export is also slightly faster (busuu 3.0 s → 1.9 s) with identical row counts. `npm run typecheck` clean, `test/AnalysisPipeline.test.ts` 15/15, `test/demoExport.test.ts` 2/2. Only `-shm` (the WAL shared-memory index) is still mapped on read, which no reader can avoid.

## 2026-11-26 09:10 — feature: per-finding reports (report.md + test.ts), regenerable from the DB

Replaced the single `.repro.ts` per finding with a folder `reports/<site>/<kind>_<shortId>/` holding a human-readable `report.md`, a thin executable `test.ts`, and `evidence.json`. Reports are now rebuilt per site from the DB and swapped in atomically, so `reports/<site>/` always mirrors the `vulnerabilities` table, and they regenerate without a re-crawl.

- Why: the old self-contained `.repro.ts` mixed the explanation and the oracle in one `console.log` script, accumulated one timestamped file per run (618 files for 59 findings), and could not be regenerated from the DB.
- What:
  - New `vulnerabilities.evidence` column (sibling-node props + reproduction urls + auth-redacted HTTP baseline); `VulnerabilityStore.record` stores it, `setEvidence`/`listReportRows`/`sitesWithFindings` added. Migration is additive (ALTER, like `segment_*`).
  - New modules: `reportEvidence.ts` (payload + header redaction), `reportMarkdown.ts` (report.md), `reportTest.ts` (test.ts template), `reportOracle.ts` (shared runtime: HTTP re-forge vs. DOM-diff oracle + session-freshness skip), `reportWriter.ts` (atomic per-site folder swap). Removed `reproductionScript.ts`.
  - `report.md`: summary table, where-to-start, legit vs forged URL, sibling-props table (authz-relevant marked), why-IDOR, evidence. `test.ts`: RED while the leak reproduces, SKIP if the session expired; delegates to `reportOracle.ts` so the verdict tracks the engine. Client-routing uses the DOM diff as oracle with remount-noise calibration; screenshots are visual evidence only.
  - New scripts: `scripts/regenerateReports.ts <START_URL|--all>` (rebuild from the DB; `--all` also prunes `reports/` folders of sites with no current findings) and `scripts/backfillEvidence.ts` (non-destructive: re-derives each finding's sibling pair purely and UPDATEs `evidence` only — never touches a finding).
  - `report.md` "Where to start" shows the crawl's seed page (`run_metadata.start_url`, the catalog listing free + paid resources), not the forged URL; section retitled "Reference vs. forged resource".
- Effect: backfill matched all 59 stored findings (0 unmatched; 3 low-confidence outside the reference set: rocketlanguages 1, babbel 2), the 6 reference sites matched high-confidence (busuu 14, promova 24, lingualeo 9, ejoy 4, pimsleur 4, getpronounce 1). Findings unchanged (UPDATE evidence only). `npm run typecheck` clean; `test/AnalysisPipeline.test.ts` 15/15 (now exercises the report writer end-to-end).

## 2026-11-25 19:20 — fix: ablation finding id mirrors the main (carrier-independent)

The ablation's `vulnerabilityId` kept the full candidate url, so one leak reached from two carriers counted twice (promova's lessons 76/77/78 under two `/my-plan/<plan>/` segments: 6 rows for 3 resources). The main pipeline's id already excludes the url (keys on origin+method+sibling-pair+path).

- Why: main and ablation must count the same way; carrier variation is not a distinct finding.
- What: `ablationVulnerabilityId` now keys on `site`+`origin`+`method`+`referenceValue->candidateValue`+candidate JSON path, url excluded. Test in `test/AblationPipeline.test.ts` (two carriers -> one finding).
- Effect: promova ablation 6 -> 3 (lessons 76/77/78, all TP). Different origins stay distinct. talkpal unchanged (its 2 are distinct siblings). The id is deterministic, so a re-run restamps rows. (courses.api lesson 77 dropped separately: its live re-forge now returns 403 — expired bearer — so the error-status guard excludes it; it was a TP at crawl time under a valid session.)
