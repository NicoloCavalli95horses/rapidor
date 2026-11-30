import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db/openDatabase';
import { HttpEventStore } from '../src/db/HttpEventStore';
import { ReactStateStore } from '../src/db/ReactStateStore';
import { PreindexedValueStore } from '../src/db/PreindexedValueStore';
import { CrawlStateStore } from '../src/db/CrawlStateStore';
import { ForgedRequestStore } from '../src/db/ForgedRequestStore';
import { AuthzClassificationStore } from '../src/db/AuthzClassificationStore';
import { VulnerabilityStore } from '../src/db/VulnerabilityStore';
import { AnalysisStatsStore } from '../src/db/AnalysisStatsStore';
import { exportSiteToDemoDb } from '../src/db/demoExport';

let root: string;
before(async () => { root = await mkdtemp(join(tmpdir(), 'crawler-test-')); });
after(async () => { await rm(root, { recursive: true, force: true }); });

/** A source DB with two sites, so the export's per-site scoping is observable. */
function seedSource(name: string): string {
  const path = join(root, name);
  const db = openDatabase({ path });
  for (const Store of [HttpEventStore, ReactStateStore, PreindexedValueStore, CrawlStateStore,
    ForgedRequestStore, AuthzClassificationStore, VulnerabilityStore, AnalysisStatsStore]) {
    new (Store as new (o: { db: typeof db; clearOnStart: boolean }) => unknown)({ db, clearOnStart: false });
  }
  for (const site of ['a.test', 'b.test']) {
    db.prepare('INSERT INTO react_states (id, site, url, fingerprint, graph, captured_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(site === 'a.test' ? 7 : 8, site, `https://${site}/`, `fp-${site}`, '{"nodes":[]}', '2026-11-27T00:00:00.000Z');
    db.prepare('INSERT INTO preindexed_values (state_id, node_id, value, path, depth) VALUES (?, ?, ?, ?, ?)')
      .run(site === 'a.test' ? 7 : 8, 'n1', '42', '["props","id"]', 1);
    db.prepare('INSERT INTO http_events (site, fingerprint, method, url, status) VALUES (?, ?, ?, ?, ?)')
      .run(site, `ev-${site}`, 'GET', `https://${site}/api/42`, 200);
    db.prepare('INSERT INTO crawl_states (site, id, url, depth, path, clickables, texts, created_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
      .run(site, 's1', `https://${site}/`, '[]', '[]', '[]', '2026-11-27T00:00:00.000Z');
    db.prepare('INSERT INTO forged_requests (site, method, url, post_data, status, headers, body, forged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(site, 'GET', `https://${site}/api/43`, '', 200, '{}', 'paid', '2026-11-27T00:00:00.000Z');
    db.prepare(`INSERT INTO vulnerabilities (id, site, reference_url, candidate_url, method, reference_value,
      candidate_value, motivation, detection_method, response_similarity, authz_diff, reported_at)
      VALUES (?, ?, ?, ?, 'GET', '42', '43', 'm', 'http', '{}', '{}', '2026-11-27T00:00:00.000Z')`)
      .run(`v-${site}`, site, `https://${site}/api/42`, `https://${site}/api/43`);
  }
  db.prepare('INSERT INTO authz_classifications (key, score, is_authz_relevant) VALUES (?, ?, ?)').run('is free', 0.9, 1);
  db.close();
  return path;
}

describe('exportSiteToDemoDb', () => {
  it('copies only the requested site, preserving react_states ids so preindex rows still resolve', () => {
    const sourceDbPath = seedSource('src-copy.db');
    const destDbPath = join(root, 'demo-copy.db');

    const result = exportSiteToDemoDb({ sourceDbPath, destDbPath, site: 'a.test' });
    assert.deepEqual(result.counts, {
      http_events: 1, react_states: 1, preindexed_values: 1, crawl_states: 1,
      forged_requests: 1, authz_classifications: 1,
    });
    assert.equal(result.sourceHttpFindings, 1);

    const dest = openDatabase({ path: destDbPath });
    assert.deepEqual(dest.prepare('SELECT site FROM react_states').all(), [{ site: 'a.test' }]);
    // The id must survive the copy, or preindexed_values.state_id would dangle.
    assert.equal((dest.prepare('SELECT id FROM react_states').get() as { id: number }).id, 7);
    assert.equal((dest.prepare(`SELECT COUNT(*) AS n FROM preindexed_values
      WHERE state_id IN (SELECT id FROM react_states WHERE site = 'a.test')`).get() as { n: number }).n, 1);
    // vulnerabilities/analysis_stats exist but stay empty: the offline run re-derives them.
    assert.equal((dest.prepare('SELECT COUNT(*) AS n FROM vulnerabilities').get() as { n: number }).n, 0);
    dest.close();
  });

  it('never writes to the source DB: its WAL is not checkpointed and its bytes stay identical', () => {
    const sourceDbPath = seedSource('src-ro.db');
    // Hold a connection open so the source still HAS a non-empty WAL at export time: closing the last
    // connection checkpoints and removes it, which would hide exactly the regression guarded here.
    const holder = openDatabase({ path: sourceDbPath });
    holder.prepare('INSERT INTO authz_classifications (key, score, is_authz_relevant) VALUES (?, ?, ?)').run('is paid', 0.8, 1);
    const snapshot = (): string[] => [sourceDbPath, `${sourceDbPath}-wal`]
      .map((p) => { const s = statSync(p); return `${s.size}:${s.mtimeMs}`; });
    const before = snapshot();
    assert.ok(statSync(`${sourceDbPath}-wal`).size > 0, 'precondition: the source has WAL frames to checkpoint');

    exportSiteToDemoDb({ sourceDbPath, destDbPath: join(root, 'demo-ro.db'), site: 'a.test' });

    // An ATTACHed source inherits this process's write flags, and merely closing such a connection
    // checkpoints the source's WAL into its main file — which is how a plain export rewrote the
    // collection DB's bytes. A readonly connection can do neither.
    assert.deepEqual(snapshot(), before);
    holder.close();
  });
});
