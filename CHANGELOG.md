# Changelog

Older entries: [docs/CHANGELOG-archive.md](docs/CHANGELOG-archive.md).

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

## 2026-11-25 17:30 — fix: authz gate rejects a value-only signal contradicted by an equal entitlement key

Promova's ablation flagged 101 `/ai-tutor/999 -> /ai-tutor/<n>` swaps (plus 2 `my-plan/…/999`). The gate passed on the tag VALUE `free_talk` ("free"), while the explicit `free` key was `false` on all 171 lessons. The forged RSC payload is the same page shell (echoed id + per-render RSC key + deploy ids), so nothing leaked. The main pipeline never proposes these swaps: the catalog is not rendered as sibling components carrying ids.

- Why: an entitlement key equal on both sides is positive evidence of the same privilege; a value that merely contains an authz word is not.
- What: `assessAuthZ` returns `nameKeys` (hits from key/path names). `httpGuards.authzGateVerdict` (shared, main + ablation) rejects when `nameKeys` is empty and the swapped resource has an authz-relevant key with an equal flag/term value. Value-only verdicts without such a key (string enums) are unchanged. Tests in `test/httpGuards.test.ts`. New `scripts/debug/authzGateAudit.ts` (`--trace`, `--value-only`), and `ablationFunnel.ts --trace`.
- Effect: main unchanged, since all 59 stored findings on the 8 sites with findings pass by key name (audit, 0 rejected); `recheckFindings` cannot test this rule. Ablation: promova 110 → 7 (6 SSR `my-plan` + 1 `courses.api`, lessons 76/77/78, the main's TPs), talkpal 2 → 2. Sites with 0 findings cannot change (the guard only removes).

## 2026-11-25 14:40 — fix: ablation aligned with the main pipeline (shared decision code)

The ablation must differ from the main pipeline ONLY in the sibling source (JSON bodies vs React components). It was judging candidates more leniently: no diff scoping, the swapped id counted as its own evidence, no `isIdenticalResponse`, no value-insensitivity.

- Why: with laxer guards the React-vs-JSON comparison was confounded by the oracle, not just by the signal.
- What: new `analysis/httpGuards.ts` (`authzGateVerdict`, `httpContentGuardReason`) used by BOTH `candidateEvaluator` and `AblationPipeline`. The ablation now runs the authz gate before the forge (scoped via the new `JsonCandidate.swapPath`, swap diff excluded, direction gate), drops `isIdenticalResponse` forges (no client-routing fallback), and defers findings to a value-insensitivity + dedup finalization. Generation uses one reference per canonical 200 GET and `isNonSerializableMarker`, like the main pipeline. `authOverride` reaches the ablation forge. `runAblationFromDb` gained the entry-point auth gate.
- Effect (`runAblationFromDb` on all 15 sites, session FRESH everywhere): promova 138 → 110, talkpal 2, every other site 0 (unchanged). Main-pipeline behaviour unchanged (refactor only; `AnalysisPipeline` tests pass). `scripts/debug/ablationFunnel.ts` replays the funnel offline stage by stage. Its findings: busuu's 14 HTTP TPs ARE generated by the ablation but fail the authz gate (the `unlocked` signal exists only in React props); getpronounce's `echo` is in no JSON body; pimsleur/lingualeo/ejoy TPs are client-routing (out of scope by construction).

## 2026-11-25 10:30 — fix: client-routing dedup keys on the swapped sibling identity, not the full route

lingualeo reported 18 client-routing findings that are really 9 premium training types, each counted twice: the same type is reached at two word-set scopes (`/en/training/wordMix` and `/en/training/word_set/8/wordMix`). The `clientRoute` dedup key (`normalizeUrl(candidateUrl)`) kept the `/word_set/8/` prefix, so the two scopes hashed to different routes and did not collapse.

- Why: the leaked *capability* is the training TYPE; the word-set is orthogonal (which words, not which paid feature). Counting type×scope double-counts the same leak and inflates the TP count.
- What: `vulnerabilityId` client-routing branch now keys on `clientSwap` = `candidateValue|location|position` (path index-from-right, or query param name) instead of `clientRoute`. Carrier-independent: identical across a path-prefix or volatile-param difference. `candidateEvaluator.recordFinding` builds the key; `normalizeUrl` is no longer used there.
- Effect: lingualeo 18 → 9. Proven from the stored rows (distinct `candidateValue|location|segment_index` per site): ejoy 4, pimsleur 4, promova 9-CLIENT, rocketlanguages 1, babbel 2 all unchanged — in the reference sites the swapped value is already unique per route, so per-value and per-route keys coincide, and "same sibling from two reference pages" still collapses. Client-routing only; HTTP findings (busuu, getpronounce, promova's 15 http) use the unchanged branch. Validated with `runAnalysisFromDb` on lingualeo/ejoy/promova/pimsleur.

## 2026-11-25 09:00 — fix: never forge our own `[non-serializable:...]` placeholder as a candidate value

A re-analysis of babbel (negative control) produced a spurious client-routing finding whose candidate value was the literal string `[non-serializable:undefined]` — the marker the browser extension stringifies an unserializable React prop into (`[non-serializable:<ctor>]`). It is our own placeholder, never a value the app uses as an identifier, so forging it into a path/route is meaningless.

- Why: the sibling React node's swapped leaf was an `undefined` prop → serialized to `[non-serializable:undefined]`; candidate generation used it as a replacement value, producing a FP (babbel path swap `0ecaf91… -> [non-serializable:undefined]`, which also compared a `placement_test` widget against a lesson).
- What: new `isNonSerializableMarker` in `candidateGenerator.ts`, applied beside `segmentBlacklist`/`sameIdShape` in `expand()` — a candidate whose replacement value matches `^\[non-serializable:.*\]$` is dropped. Main pipeline only (the marker is a React artifact; the ablation reads JSON bodies, where it never appears).
- Effect: babbel 3 → 2 findings (the two `content_release_id` client-routing swaps remain, under manual TP/FP review). Provable no-op elsewhere: across the whole DB only babbel's one finding had a marker as `candidate_value`, so no reference-site TP is affected (no full reference re-run needed).

## 2026-11-24 21:40 — feature: `node.dom` = the element's opening tag (extension build 57); chrome zone reads only the element's own tag

The extension stored each node's full `outerHTML`, repeating every subtree at each ancestor, although the chrome-zone skip only needs the element's own tag/role/class.

- Extension (`bridge.js`, build 57): `dom` is the start tag, serialized from a shallow copy in an inert document (no custom-element constructor, no resource load). Checked in Chromium: equal to `openingTag(outerHTML)` on every element, SVG/void/`>`-in-attribute included.
- `domZone.openingTag` + `domChromeZone` reads only the element's own tag (`\srole=`/`\sclass=`, whole attribute names). Before, a role/class anywhere in the subtree counted: babbel's app wrapper was "navigation" through a nested `role="navigation"`, so its descendants were skipped.
- Stored `react_states` trimmed to the same form (backup first, then `VACUUM`): `storage/crawler.db` 11.5 -> 7.0 GB (graphs 7.6 -> 3.1 GB), `demo/crawler.db` 0.94 -> 0.41 GB. Backup vs trimmed, same code: identical candidates, chrome skips and `reactContentKey` on all 15 sites.
- Effect vs the old rule: identical on every site but babbel (+40 generation candidates, `lesson-player -> root/lesson-root/…`) and rocketlanguages (2 590 nodes no longer chrome, 0 candidate change). Reference sites unchanged.
- babbel `runAnalysisFromDb`: the +40 candidates are all rejected. It now stores 3 CLIENT findings (was 0 on 2026-11-23) from candidates the old rule produced too, so NOT from this change: a `[non-serializable:undefined]` extension sentinel used as a path value, and 2 `content_release_id` lesson swaps passing on `unlocked` only. Open: to investigate.
- Build docs: `yarn build:chrome` (production + ONNX/offscreen assets), not the development build the docs named.
- Extension build 58: same, minus an unused `prop-types` import in `bridge.js` (no longer bundled).
