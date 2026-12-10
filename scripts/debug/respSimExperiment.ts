// Response-similarity threshold experiment: replays the REAL HTTP detection path over an
// already-captured DB and dumps every finding, so the same inputs can be re-judged with the ratio
// arms of the oracle ON (RESP_SIM_MODE=ratio, the shipped behaviour) and OFF (RESP_SIM_MODE=none,
// status + content-type only, the thresholdless oracle). Diffing the two CSVs says whether the 0.45
// threshold decides anything on our data.
//
// Fully offline: `offline: true` means every forged response MUST already be in forged_requests (a
// miss throws rather than hitting the network) and the live-only client-routing phase is skipped, so
// this replay covers the HTTP arm only. Run it against a COPY of the DB: it rewrites that copy's
// `vulnerabilities` / `analysis_stats` rows for the sites it replays (inputs are never touched).
//
//   cp storage/rapidor.db /tmp/replay.db
//   RESP_SIM_MODE=ratio npx tsx scripts/debug/respSimExperiment.ts --db /tmp/replay.db --out /tmp/ratio.csv
//   RESP_SIM_MODE=none  npx tsx scripts/debug/respSimExperiment.ts --db /tmp/replay.db --out /tmp/none.csv
import { log, LogLevel } from 'crawlee';
import { writeFileSync } from 'node:fs';
import { openDatabase } from '../../src/db/openDatabase';
import { HttpEventStore } from '../../src/db/HttpEventStore';
import { PreindexedValueStore } from '../../src/db/PreindexedValueStore';
import { ReactStateStore } from '../../src/db/ReactStateStore';
import { CrawlStateStore } from '../../src/db/CrawlStateStore';
import { VulnerabilityStore } from '../../src/db/VulnerabilityStore';
import { AnalysisStatsStore } from '../../src/db/AnalysisStatsStore';
import { ForgedRequestStore } from '../../src/db/ForgedRequestStore';
import { AuthzClassificationStore } from '../../src/db/AuthzClassificationStore';
import { AuthzClassifier } from '../../src/analysis/authzClassifier';
import { AnalysisPipeline } from '../../src/analysis/AnalysisPipeline';
import { config } from '../../src/config';

log.setLevel(process.env.LOG_LEVEL?.toLowerCase() === 'debug' ? LogLevel.DEBUG : LogLevel.INFO);

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}

const dbPath = flag('db');
const outPath = flag('out');
if (!dbPath || !outPath) {
  console.error('Usage: npx tsx scripts/debug/respSimExperiment.ts --db <copy.db> --out <findings.csv> [--sites a,b]');
  process.exit(1);
}
if (dbPath === config.db.path) {
  console.error(`Refusing to replay against the live DB (${config.db.path}): pass a copy with --db`);
  process.exit(1);
}

const db = openDatabase({ path: dbPath });
const httpEventStore = new HttpEventStore({ db, clearOnStart: false });
const preindexStore = new PreindexedValueStore({ db, clearOnStart: false });
const reactStateStore = new ReactStateStore({ db, clearOnStart: false });
const crawlStateStore = new CrawlStateStore({ db, clearOnStart: false });
const vulnerabilityStore = new VulnerabilityStore({ db, clearOnStart: false });
const statsStore = new AnalysisStatsStore({ db, clearOnStart: false });
const forgedRequestStore = new ForgedRequestStore({ db, clearOnStart: false });
const classifier = new AuthzClassifier(new AuthzClassificationStore({ db, clearOnStart: false }));

// Sites worth replaying: those with a forged_requests cache (no cache => the HTTP arm has nothing to
// re-judge offline). `--sites` narrows it further.
const cached = (db.prepare('SELECT DISTINCT site FROM forged_requests ORDER BY site').all() as { site: string }[]).map((r) => r.site);
const only = flag('sites')?.split(',').map((s) => s.trim()).filter(Boolean);
const sites = only ? cached.filter((s) => only.includes(s)) : cached;

console.log(`RESP_SIM_MODE=${process.env.RESP_SIM_MODE ?? 'ratio (default)'} | db=${dbPath}`);
console.log(`replaying ${sites.length} site(s): ${sites.join(', ')}`);

const rows: string[] = ['site,detection_method,method,reference_url,candidate_url,reference_value,candidate_value,ref_len,cand_len,ref_keys,cand_keys,motivation'];
const errors: string[] = [];

for (const site of sites) {
  const pipeline = new AnalysisPipeline({
    httpEventStore, preindexStore, reactStateStore, crawlStateStore, vulnerabilityStore, statsStore,
    forgedRequestStore, classifier,
    options: {
      maxConcurrentRequests: config.analysis.maxConcurrentRequests,
      timeBetweenRequestsMs: 0,
      dbPath,
      reportsDir: config.analysis.reportsDir,
      clientRoutingProbe: config.analysis.clientRoutingProbe,
      maxSegmentMatches: config.analysis.maxSegmentMatches,
      maxGeneratedRequests: config.analysis.maxGeneratedRequests,
      clientRoutingConcurrency: config.analysis.clientRoutingConcurrency,
      notFoundDomMaxDiff: config.analysis.notFoundDomMaxDiff,
      segmentBlacklist: config.analysis.segmentBlacklist,
      paramBlacklist: config.analysis.paramBlacklist,
      clientRoutingFullNavigationEscalation: config.analysis.clientRoutingFullNavigationEscalation,
      authzDirectionGate: config.analysis.authzDirectionGate,
      clientRoutingEscalationAttempts: config.analysis.clientRoutingEscalationAttempts,
      clientRoutingPathCoherence: config.analysis.clientRoutingPathCoherence,
      offline: true,   // HTTP-only, cache-served forges, no network, no browser
    },
  });
  vulnerabilityStore.clearSite({ site });
  statsStore.clearSite({ site });
  try {
    await pipeline.runForSite({ site, explorationMs: 0 });
  } catch (e) {
    errors.push(`${site}: ${(e as Error).message}`);
    console.error(`!! ${site} failed: ${(e as Error).message}`);
    continue;
  }
  const found = db.prepare(
    `SELECT site, detection_method, method, reference_url, candidate_url, reference_value, candidate_value,
            response_similarity, motivation
       FROM vulnerabilities WHERE site = ? ORDER BY candidate_url, candidate_value`,
  ).all(site) as Record<string, string>[];
  console.log(`  ${site}: ${found.length} HTTP finding(s)`);
  for (const v of found) {
    let s: any = {};
    try { s = JSON.parse(v.response_similarity); } catch { /* keep blanks */ }
    const q = (x: unknown) => `"${String(x ?? '').replace(/"/g, '""')}"`;
    rows.push([
      q(v.site), q(v.detection_method), q(v.method), q(v.reference_url), q(v.candidate_url),
      q(v.reference_value), q(v.candidate_value),
      s.bodyLength?.refLen ?? '', s.bodyLength?.candLen ?? '',
      s.bodyShape?.refKeys ?? '', s.bodyShape?.candKeys ?? '',
      q(v.motivation),
    ].join(','));
  }
}

writeFileSync(outPath, rows.join('\n') + '\n');
console.log(`\n${rows.length - 1} finding(s) total -> ${outPath}`);
if (errors.length) console.log(`${errors.length} site(s) errored:\n  ${errors.join('\n  ')}`);
process.exit(0);
