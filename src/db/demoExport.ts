import Database from 'better-sqlite3';
import { openDatabase } from './openDatabase';
import { HttpEventStore } from './HttpEventStore';
import { ReactStateStore } from './ReactStateStore';
import { PreindexedValueStore } from './PreindexedValueStore';
import { CrawlStateStore } from './CrawlStateStore';
import { ForgedRequestStore } from './ForgedRequestStore';
import { AuthzClassificationStore } from './AuthzClassificationStore';
import { VulnerabilityStore } from './VulnerabilityStore';
import { AnalysisStatsStore } from './AnalysisStatsStore';

export interface DemoExportResult {
  site: string;
  counts: Record<string, number>;   // rows copied into the demo, per table
  sourceHttpFindings: number;       // HTTP findings the source currently has for the site (what the demo should re-derive)
}

/**
 * Streams one table's rows from the read-only source connection into the destination, column for column
 * (EVERY column, ids included: react_states' autoincrement ids must survive the copy or
 * preindexed_values.state_id would point at the wrong row). Row-at-a-time via `iterate`, so a site's
 * multi-GB react_states never materialises as one array.
 */
function copyTable({ source, dest, table, where, params, orIgnore }: {
  source: Database.Database; dest: Database.Database; table: string;
  where?: string; params?: unknown[]; orIgnore?: boolean;
}): void {
  const columns = (source.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => `"${c.name}"`);
  const insert = dest.prepare(
    `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  );
  const select = source.prepare(`SELECT ${columns.join(', ')} FROM ${table} ${where ?? ''}`);
  for (const row of select.iterate(...(params ?? [])) as Iterable<Record<string, unknown>>) {
    insert.run(Object.values(row));
  }
}

/**
 * Copies one site's HTTP-detection inputs from a full crawler DB into a small, self-contained demo DB,
 * so the offline demo analysis (AnalysisPipelineOptions.offline, see scripts/runDemo.ts) re-derives the
 * same findings deterministically without ever touching the network.
 *
 * Overwrites only the given site's rows in the destination (other sites already in the demo are kept),
 * so re-running it after a fresh crawl/analysis simply refreshes that site's snapshot.
 *
 * Copied: `http_events`, `react_states`, `preindexed_values` (via its `state_id` link to react_states),
 * `crawl_states`, `forged_requests` (the recorded live responses the offline forge replays), and
 * `authz_classifications` + `authz_polarity` (global, pure functions of the key string — copied whole). Deliberately NOT
 * copied: `vulnerabilities`/`analysis_stats` (the demo regenerates those when it runs) and anything the
 * client-routing phase needs (the demo is HTTP-only — see demo/README.md). The destination's own
 * `vulnerabilities`/`analysis_stats` tables are created (empty) so the offline run has somewhere to write.
 */
export function exportSiteToDemoDb({ sourceDbPath, destDbPath, site }: {
  sourceDbPath: string; destDbPath: string; site: string;
}): DemoExportResult {
  if (sourceDbPath === destDbPath) throw new Error('exportSiteToDemoDb: source and destination must differ');

  const db = openDatabase({ path: destDbPath });
  // Create every table the demo needs, reusing each store's own `CREATE TABLE IF NOT EXISTS` DDL so the
  // schema can never drift from the real one. clearOnStart:false — we only add/replace the site's rows.
  new HttpEventStore({ db, clearOnStart: false });
  new ReactStateStore({ db, clearOnStart: false });
  new PreindexedValueStore({ db, clearOnStart: false });
  new CrawlStateStore({ db, clearOnStart: false });
  new ForgedRequestStore({ db, clearOnStart: false });
  new AuthzClassificationStore({ db, clearOnStart: false });
  new VulnerabilityStore({ db, clearOnStart: false });     // written by the offline run, created here
  new AnalysisStatsStore({ db, clearOnStart: false });     // written by the offline run, created here

  // The source is opened in its OWN read-only connection, never ATTACHed: an ATTACH inherits the write
  // flags of this connection, and better-sqlite3 has no URI support (`file:...?mode=ro` fails), so the
  // collection DB was reachable for writing — and a plain open was enough to CHECKPOINT its WAL into the
  // file. A `readonly` connection cannot write and cannot checkpoint, so an export leaves the source's
  // bytes untouched. Price: rows stream through this process instead of a single cross-db INSERT…SELECT.
  const source = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
  try {
    const copy = db.transaction(() => {
      // Clear this site's existing rows first (preindexed_values before react_states, since it is
      // filtered through react_states' ids — same ordering as PreindexedValueStore.clearSite).
      db.prepare('DELETE FROM preindexed_values WHERE state_id IN (SELECT id FROM react_states WHERE site = ?)').run(site);
      db.prepare('DELETE FROM http_events WHERE site = ?').run(site);
      db.prepare('DELETE FROM react_states WHERE site = ?').run(site);
      db.prepare('DELETE FROM crawl_states WHERE site = ?').run(site);
      db.prepare('DELETE FROM forged_requests WHERE site = ?').run(site);

      // react_states first: its ids are preserved by copyTable, so preindexed_values.state_id keeps
      // pointing at the right rows.
      copyTable({ source, dest: db, table: 'react_states', where: 'WHERE site = ?', params: [site] });
      copyTable({ source, dest: db, table: 'http_events', where: 'WHERE site = ?', params: [site] });
      copyTable({
        source, dest: db, table: 'preindexed_values',
        where: 'WHERE state_id IN (SELECT id FROM react_states WHERE site = ?)', params: [site],
      });
      copyTable({ source, dest: db, table: 'crawl_states', where: 'WHERE site = ?', params: [site] });
      copyTable({ source, dest: db, table: 'forged_requests', where: 'WHERE site = ?', params: [site] });
      // Global classifier cache: a pure function of the key string, independent of site/run. Copied whole
      // (small), OR IGNORE so re-running never duplicates or overwrites existing rows.
      copyTable({ source, dest: db, table: 'authz_classifications', orIgnore: true });
      // Same for the polarity cache, so the offline demo never loads the NLI model. A source DB written
      // before the table existed has none: skip rather than fail.
      const hasPolarity = source.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'authz_polarity'").get();
      if (hasPolarity) copyTable({ source, dest: db, table: 'authz_polarity', orIgnore: true });
    });
    copy();

    const countSite = (table: string): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE site = ?`).get(site) as { n: number }).n;
    const counts: Record<string, number> = {
      http_events: countSite('http_events'),
      react_states: countSite('react_states'),
      preindexed_values: (db.prepare('SELECT COUNT(*) AS n FROM preindexed_values WHERE state_id IN (SELECT id FROM react_states WHERE site = ?)').get(site) as { n: number }).n,
      crawl_states: countSite('crawl_states'),
      forged_requests: countSite('forged_requests'),
      authz_classifications: (db.prepare('SELECT COUNT(*) AS n FROM authz_classifications').get() as { n: number }).n,
    };
    const sourceHttpFindings = (source.prepare(
      "SELECT COUNT(*) AS n FROM vulnerabilities WHERE site = ? AND detection_method = 'http'",
    ).get(site) as { n: number }).n;

    return { site, counts, sourceHttpFindings };
  } finally {
    source.close();
    db.close();
  }
}
