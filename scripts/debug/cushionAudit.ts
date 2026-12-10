// Is the -0.20 direction cushion (MIN_DIRECTION_DELTA) ever load-bearing?
//
// The cushion changes a verdict ONLY for a candidate whose summed direction vote lands in (-0.20, 0):
// with it the candidate is KEPT, without it DROPPED. Every other candidate is unaffected, because
// delta < -0.20 implies delta < 0. So the audit measures that band with the REAL gate code.
//
// Read-only by intent: it stops at the pure authz gate, which the pipeline runs BEFORE any forge or
// client-routing probe, so there is no network and no finding is recomputed. Point DB_FILE at a COPY.
//   DB_FILE=/path/work.db npx tsx scripts/debug/cushionAudit.ts --findings   (the 59 stored findings)
//   DB_FILE=/path/work.db npx tsx scripts/debug/cushionAudit.ts --all-candidates [site ...]
import Database from 'better-sqlite3';
import { HttpEventStore } from '../../src/db/HttpEventStore';
import { PreindexedValueStore } from '../../src/db/PreindexedValueStore';
import { ReactStateStore } from '../../src/db/ReactStateStore';
import { CrawlStateStore } from '../../src/db/CrawlStateStore';
import { AuthzClassificationStore } from '../../src/db/AuthzClassificationStore';
import { AuthzClassifier, assessAuthZ, assessDirection } from '../../src/analysis/authzClassifier';
import { CandidateGenerator, type UrlCandidate } from '../../src/analysis/candidateGenerator';
import { candidateUrlFor, spliceSegment } from '../../src/analysis/segments';
import { compareObj, scopeDiffsToResource, excludeSwapDiff } from '../../src/analysis/responseEvaluate';
import { normalizeUrl } from '../../src/analysis/findings';
import { config } from '../../src/config';

const DB_FILE = process.env.DB_FILE;
if (!DB_FILE) throw new Error('set DB_FILE to a COPY of the database');
const db = new Database(DB_FILE);
const httpEventStore = new HttpEventStore({ db, clearOnStart: false });
const reactStateStore = new ReactStateStore({ db, clearOnStart: false });
const crawlStateStore = new CrawlStateStore({ db, clearOnStart: false });
const classifier = new AuthzClassifier(new AuthzClassificationStore({ db, clearOnStart: false }));
const generator = new CandidateGenerator({
  preindexStore: new PreindexedValueStore({ db, clearOnStart: false }), reactStateStore,
  maxSegmentMatches: config.analysis.maxSegmentMatches,
  segmentBlacklist: config.analysis.segmentBlacklist, paramBlacklist: config.analysis.paramBlacklist,
});

const CUSHION = 0.20;

/**
 * The gate's own view of one candidate, up to and including the direction vote. Mirrors
 * authzGateVerdict step by step (same scoping, same swap-diff exclusion, same assessAuthZ) and then
 * calls the REAL assessDirection, keeping its raw `delta` instead of the boolean it derives.
 */
async function directionOf(c: UrlCandidate['candidate']): Promise<{ reached: boolean; delta: number; evidence: string[] }> {
  const scoped = scopeDiffsToResource({ differences: compareObj(c.referenceProps, c.candidateProps), swapPath: c.path });
  const authz = await assessAuthZ({ differences: excludeSwapDiff({ differences: scoped, swapPath: c.path }), classifier });
  if (!authz.isAuthzRelevant) return { reached: false, delta: 0, evidence: [] };
  const d = await assessDirection({ authz, classifier });
  return { reached: true, delta: d.delta, evidence: d.evidence };
}

type Bucket = 'kept: delta > 0' | 'kept: delta == 0' | 'IN BAND -0.20 < delta < 0' | 'dropped: delta <= -0.20';
const bucketOf = (delta: number): Bucket => delta > 0 ? 'kept: delta > 0'
  : delta === 0 ? 'kept: delta == 0'
  : delta > -CUSHION ? 'IN BAND -0.20 < delta < 0' : 'dropped: delta <= -0.20';

const tally: Record<string, number> = {};
const bump = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; };
const inBand: string[] = [];

const mode = process.argv[2] ?? '--findings';
const rest = process.argv.slice(3);

if (mode === '--findings') {
  // Every stored finding, HTTP and client-side: regenerate its candidate from the captured state and
  // re-derive the direction vote from the props that produced it.
  const rows = db.prepare('SELECT site, reference_url r, candidate_url c, reference_value rv, candidate_value cv, detection_method d FROM vulnerabilities ORDER BY site').all() as
    { site: string; r: string; c: string; rv: string; cv: string; d: string }[];
  let notRegenerated = 0;
  for (const row of rows) {
    generator.reset();
    const found = generator.findUrlCandidates({ url: row.r, site: row.site });
    const matches = found.items.filter((it) => (it.segment.value === row.rv || String(it.candidate.referenceValue) === row.rv) && it.candidate.candidateValue === row.cv);
    if (matches.length === 0) { notRegenerated++; console.log(`  [${row.d}] ${row.site} ${row.rv} -> ${row.cv}: NOT REGENERATED`); continue; }
    // The finding was recorded, so the gate passed on at least one matching pair: report that pair.
    let best: { reached: boolean; delta: number; evidence: string[] } | undefined;
    for (const m of matches) {
      const r = await directionOf(m.candidate);
      if (!r.reached) continue;
      if (!best || r.delta > best.delta) best = r;   // the pair the gate would have let through
    }
    if (!best) { notRegenerated++; console.log(`  [${row.d}] ${row.site} ${row.rv} -> ${row.cv}: no authz-relevant pair`); continue; }
    const b = bucketOf(best.delta);
    bump(`${row.d} | ${b}`);
    if (b === 'IN BAND -0.20 < delta < 0') inBand.push(`${row.site} [${row.d}] ${row.rv}->${row.cv} delta=${best.delta.toFixed(4)} ${best.evidence.join(' ')}`);
    console.log(`  [${row.d}] ${row.site} ${row.rv} -> ${row.cv} delta=${best.delta.toFixed(4)} ${b} ${best.evidence.join(' ')}`);
  }
  console.log(`\nfindings examined: ${rows.length}, not regenerated: ${notRegenerated}`);
}

if (mode === '--all-candidates') {
  // The whole candidate population of a site, faithful to AnalysisPipeline's two generation loops:
  // HTTP (unique 200 GETs) and client-side (the crawler's own page urls). Both reach the same gate.
  const sites = rest.length > 0 ? rest : (db.prepare('SELECT DISTINCT site FROM vulnerabilities').all() as { site: string }[]).map((s) => s.site);
  for (const site of sites) {
    generator.reset();
    const events = httpEventStore.listMetaBySite(site);
    const pageUrls = reactStateStore.listUrlsBySite(site);
    const historyUrls = new Set<string>([
      ...events.map((e) => normalizeUrl(e.url)),
      ...pageUrls.map((u) => normalizeUrl(u)),
      ...crawlStateStore.listBySite(site).map((s) => normalizeUrl(s.url)),
    ]);
    const uniqueGets: typeof events = [];
    const seenEventUrls = new Set<string>();
    for (const e of events) {
      if (e.method.toUpperCase() !== 'GET' || e.status !== 200) continue;
      const canon = normalizeUrl(e.url);
      if (seenEventUrls.has(canon)) continue;
      seenEventUrls.add(canon);
      uniqueGets.push(e);
    }
    const seen = new Set<string>();
    let gated = 0, generated = 0;
    const scan = async (url: string, kind: 'http' | 'client') => {
      const found = generator.findUrlCandidates({ url, site });
      for (const { segment, candidate } of found.items) {
        generated++;
        // Mirrors the pipeline's three candidate URL shapes: the HTTP forge url, the client-routing
        // QUERY branch, and the client-routing PATH branch (spliceSegment) that busuu's objective_<uuid>
        // and lingualeo's training routes come from. Omitting the path branch hid a whole candidate
        // class behind the history filter, since its url collapsed onto the reference page.
        const sub = kind === 'http' ? 'http' : segment.paramName ? 'query' : 'path';
        const cu = sub === 'http' ? candidateUrlFor({ url, segment, value: candidate.candidateValue })
          : sub === 'query' ? (() => { const u = new URL(url); u.searchParams.set(segment.paramName!, candidate.candidateValue); return u.href; })()
          : spliceSegment({ parts: segment.parts, index: segment.index, value: candidate.candidateValue, query: segment.query });
        if (historyUrls.has(normalizeUrl(cu))) continue;
        const key = `${kind}|${sub}|${normalizeUrl(cu)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const r = await directionOf(candidate);
        if (!r.reached) continue;
        gated++;
        const b = bucketOf(r.delta);
        bump(`${kind} | ${b}`);
        if (b === 'IN BAND -0.20 < delta < 0') inBand.push(`${site} [${kind}] ${segment.value}->${candidate.candidateValue} delta=${r.delta.toFixed(4)} ${r.evidence.join(' ')}`);
      }
    };
    for (const e of uniqueGets) { if (seen.size > config.analysis.maxGeneratedRequests) break; await scan(e.url, 'http'); }
    for (const u of pageUrls) { if (seen.size > config.analysis.maxGeneratedRequests) break; await scan(u, 'client'); }
    console.log(`  ${site}: generated=${generated} reached-direction-gate=${gated}`);
  }
}

console.log('\n==== direction-vote buckets ====');
for (const [k, n] of Object.entries(tally).sort()) console.log(`  ${n}\t${k}`);
console.log(`\nCANDIDATES IN THE CUSHION BAND (the only ones zeroing it would change): ${inBand.length}`);
for (const line of inBand) console.log(`  ${line}`);
