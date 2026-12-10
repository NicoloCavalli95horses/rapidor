// Read-only: for the integer-id findings, list every sibling of the swapped component with its
// entitlement relative to the (free) reference: paid (direction vote > 0), same (no authz-relevant
// diff, or a zero vote), or freer. Opens the DB with readonly:true, so nothing can be written.
import Database from 'better-sqlite3';
import { PreindexedValueStore } from '../../src/db/PreindexedValueStore';
import { ReactStateStore } from '../../src/db/ReactStateStore';
import { AuthzClassificationStore } from '../../src/db/AuthzClassificationStore';
import { AuthzClassifier, assessAuthZ, assessDirection } from '../../src/analysis/authzClassifier';
import { CandidateGenerator } from '../../src/analysis/candidateGenerator';
import { compareObj, scopeDiffsToResource, excludeSwapDiff } from '../../src/analysis/responseEvaluate';
import { config } from '../../src/config';

const db = new Database(process.env.DB_FILE ?? config.db.path, { readonly: true, fileMustExist: true });
const reactStateStore = new ReactStateStore({ db, clearOnStart: false });
const classifier = new AuthzClassifier(new AuthzClassificationStore({ db, clearOnStart: false }));
const generator = new CandidateGenerator({
  preindexStore: new PreindexedValueStore({ db, clearOnStart: false }), reactStateStore,
  maxSegmentMatches: config.analysis.maxSegmentMatches,
  segmentBlacklist: config.analysis.segmentBlacklist, paramBlacklist: config.analysis.paramBlacklist,
});

const refs = db.prepare(`SELECT DISTINCT site, reference_url r, reference_value rv FROM vulnerabilities
  WHERE candidate_value NOT GLOB '*[^0-9]*' ORDER BY site`).all() as { site: string; r: string; rv: string }[];
for (const { site, r, rv } of refs) {
  generator.reset();
  const found = generator.findUrlCandidates({ url: r, site });
  const byValue = new Map<string, string>();
  for (const { segment, candidate } of found.items) {
    if (segment.value !== rv && String(candidate.referenceValue) !== rv) continue;
    if (!/^\d+$/.test(candidate.candidateValue)) continue;
    const scoped = scopeDiffsToResource({ differences: compareObj(candidate.referenceProps, candidate.candidateProps), swapPath: candidate.path });
    const authz = await assessAuthZ({ differences: excludeSwapDiff({ differences: scoped, swapPath: candidate.path }), classifier });
    let verdict = 'same';
    if (authz.isAuthzRelevant) {
      const d = await assessDirection({ authz, classifier });
      verdict = d.delta > 0 ? 'paid' : d.delta < 0 ? 'freer' : 'same';
    }
    const prev = byValue.get(candidate.candidateValue);
    if (prev !== 'paid') byValue.set(candidate.candidateValue, verdict);   // a value is paid if any pair says so
  }
  const sorted = [...byValue.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));
  const count = (v: string) => sorted.filter(([, x]) => x === v).length;
  console.log(`${site} ref=${rv} ${r.replace(/^https:\/\//, '').slice(0, 70)}`);
  console.log(`  paid=${count('paid')} same=${count('same')} freer=${count('freer')} :: ${sorted.map(([k, v]) => `${k}:${v[0]}`).join(' ')}`);
}
