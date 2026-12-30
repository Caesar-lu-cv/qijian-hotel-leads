import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  cleanText, normalizeCity, normalizeProvince, normalizeNameKey, dedupeKey, dedupeKeys,
  idOf, phonesFrom, extractPhones, uniqueStrings, detectOpeningEvidence, classifyOpening, todayIso,
} from './normalize.mjs';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'incremental',
  province TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  stats_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS source_items (
  source TEXT NOT NULL,
  source_item_id TEXT NOT NULL,
  content_hash TEXT NOT NULL DEFAULT '',
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  lead_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source, source_item_id)
);
CREATE TABLE IF NOT EXISTS leads (
  lead_id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  province TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  phones_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  source_urls_json TEXT NOT NULL DEFAULT '[]',
  opening_evidence TEXT NOT NULL DEFAULT '',
  opening_status TEXT NOT NULL DEFAULT '',
  opening_score INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  first_run_id TEXT NOT NULL DEFAULT '',
  last_run_id TEXT NOT NULL DEFAULT '',
  first_source TEXT NOT NULL DEFAULT '',
  seen_count INTEGER NOT NULL DEFAULT 1,
  is_new INTEGER NOT NULL DEFAULT 0,
  opening_candidate INTEGER NOT NULL DEFAULT 0,
  is_new_opening INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT '库内',
  notes TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL
);
CREATE TABLE IF NOT EXISTS observations (
  obs_id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  source_item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  province TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  phones_json TEXT NOT NULL DEFAULT '[]',
  source_url TEXT NOT NULL DEFAULT '',
  published_at TEXT NOT NULL DEFAULT '',
  observed_at TEXT NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  opening_evidence TEXT NOT NULL DEFAULT '',
  raw_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS run_leads (
  run_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  change_type TEXT NOT NULL DEFAULT 'seen',
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, lead_id)
);
CREATE TABLE IF NOT EXISTS lead_keys (
  lookup_key TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  PRIMARY KEY (lookup_key, lead_id)
);
CREATE TABLE IF NOT EXISTS source_cursors (
  cursor_key TEXT PRIMARY KEY,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leads_city ON leads(city);
CREATE INDEX IF NOT EXISTS idx_leads_province ON leads(province);
CREATE INDEX IF NOT EXISTS idx_leads_new ON leads(is_new);
CREATE INDEX IF NOT EXISTS idx_leads_opening ON leads(opening_candidate);
CREATE INDEX IF NOT EXISTS idx_observations_lead ON observations(lead_id);
CREATE INDEX IF NOT EXISTS idx_observations_source ON observations(source);
CREATE INDEX IF NOT EXISTS idx_lead_keys_lead ON lead_keys(lead_id);
`;

export const POSTGRES_SCHEMA_SQL = SCHEMA_SQL;

function parseJson(v, fallback) {
  if (v == null) return fallback;
  if (Array.isArray(v) || typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
}

function leadFromRow(row) {
  if (!row) return null;
  return {
    leadId: row.lead_id,
    dedupeKey: row.dedupe_key,
    name: row.name,
    city: row.city || '',
    province: row.province || '',
    address: row.address || '',
    phones: parseJson(row.phones_json, []),
    sources: parseJson(row.sources_json, []),
    sourceUrls: parseJson(row.source_urls_json, []),
    openingEvidence: row.opening_evidence || '',
    openingStatus: row.opening_status || '',
    openingScore: Number(row.opening_score) || 0,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    firstRunId: row.first_run_id || '',
    lastRunId: row.last_run_id || '',
    firstSource: row.first_source || '',
    seenCount: Number(row.seen_count) || 0,
    isNew: Number(row.is_new) || 0,
    openingCandidate: Number(row.opening_candidate) || 0,
    isNewOpening: Number(row.is_new_opening) || 0,
    status: row.status || '库内',
    notes: row.notes || '',
    lat: row.lat == null ? null : Number(row.lat),
    lng: row.lng == null ? null : Number(row.lng),
  };
}

function runFromRow(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    source: row.source || '',
    mode: row.mode || 'incremental',
    province: row.province || '',
    city: row.city || '',
    args: parseJson(row.args_json, {}),
    startedAt: row.started_at,
    finishedAt: row.finished_at || '',
    status: row.status || 'running',
    stats: parseJson(row.stats_json, {}),
  };
}

function statusOf(isNew, openingCandidate) {
  if (isNew && openingCandidate) return '新店候选';
  if (isNew) return '新发现';
  if (openingCandidate) return '开业候选';
  return '库内';
}

class SqliteStore {
  constructor({ dbPath }) {
    this.kind = 'sqlite';
    this.dbPath = dbPath;
    this.db = null;
  }

  async init() {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const { DatabaseSync } = await import('node:sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA_SQL);
    const cols = this.db.prepare('PRAGMA table_info(leads)').all().map((c) => c.name);
    if (!cols.includes('opening_status')) this.db.exec("ALTER TABLE leads ADD COLUMN opening_status TEXT NOT NULL DEFAULT ''");
    this.backfillLeadKeys();
  }

  q(sql, ...params) { return this.db.prepare(sql); }

  /** 兼容旧库：为已有 leads 回填门店级规范化键（只新增 lead_keys 映射，不改动 leads/run_leads 原数据）。 */
  backfillLeadKeys() {
    const rows = this.q('SELECT lead_id,name,city,province FROM leads').all();
    const ins = this.q('INSERT OR IGNORE INTO lead_keys (lookup_key,lead_id) VALUES (?,?)');
    for (const r of rows) {
      for (const k of dedupeKeys(r.name, r.city, r.province).slice(0, 1)) ins.run(k, r.lead_id);
    }
    // 旧库曾被品牌级 dedupe 折叠的分店名只存在于 observations 中，一并回填其门店级键，避免升级后首轮被误报新增
    const obsRows = this.q("SELECT DISTINCT lead_id,name,city,province FROM observations WHERE lead_id<>''").all();
    for (const r of obsRows) {
      for (const k of dedupeKeys(r.name, r.city, r.province).slice(0, 1)) ins.run(k, r.lead_id);
    }
  }

  async startRun(run) {
    const r = {
      run_id: run.runId, source: run.source || '', mode: run.mode || 'incremental',
      province: run.province || '', city: run.city || '', args_json: JSON.stringify(run.args || {}),
      started_at: run.startedAt || todayIso(), finished_at: run.finishedAt || '',
      status: run.status || 'running', stats_json: JSON.stringify(run.stats || {}),
    };
    this.q(`INSERT INTO runs (run_id,source,mode,province,city,args_json,started_at,finished_at,status,stats_json)
            VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      r.run_id, r.source, r.mode, r.province, r.city, r.args_json, r.started_at, r.finished_at, r.status, r.stats_json);
    return run;
  }

  async finishRun(runId, status = 'finished', stats = {}) {
    this.q('UPDATE runs SET finished_at=?, status=?, stats_json=? WHERE run_id=?')
      .run(todayIso(), status, JSON.stringify(stats || {}), runId);
  }

  async findLeadByKeys(keys) {
    const list = [...new Set((keys || []).filter(Boolean))];
    if (!list.length) return null;
    const ph = list.map(() => '?').join(',');
    let row = this.q(`SELECT * FROM leads WHERE dedupe_key IN (${ph}) ORDER BY first_seen_at ASC, lead_id ASC LIMIT 1`).get(...list);
    if (!row) {
      row = this.q(`SELECT l.* FROM leads l JOIN lead_keys k ON k.lead_id=l.lead_id
        WHERE k.lookup_key IN (${ph}) ORDER BY l.first_seen_at ASC, l.lead_id ASC LIMIT 1`).get(...list);
    }
    return leadFromRow(row);
  }

  async getLeadByDedupeKey(key) {
    return this.findLeadByKeys([key]);
  }

  async addLeadKey(key, leadId) {
    if (!key || !leadId) return;
    this.q('INSERT OR IGNORE INTO lead_keys (lookup_key,lead_id) VALUES (?,?)').run(key, leadId);
  }

  async getLeadById(id) {
    return leadFromRow(this.q('SELECT * FROM leads WHERE lead_id=?').get(id));
  }

  async insertLead(lead) {
    this.q(`INSERT INTO leads (
      lead_id,dedupe_key,name,city,province,address,phones_json,sources_json,source_urls_json,
      opening_evidence,opening_status,opening_score,first_seen_at,last_seen_at,first_run_id,last_run_id,
      first_source,seen_count,is_new,opening_candidate,is_new_opening,status,notes,lat,lng
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      lead.leadId, lead.dedupeKey, lead.name, lead.city || '', lead.province || '', lead.address || '',
      JSON.stringify(lead.phones || []), JSON.stringify(lead.sources || []), JSON.stringify(lead.sourceUrls || []),
      lead.openingEvidence || '', lead.openingStatus || '', lead.openingScore || 0, lead.firstSeenAt, lead.lastSeenAt,
      lead.firstRunId || '', lead.lastRunId || '', lead.firstSource || '', lead.seenCount || 1,
      lead.isNew ? 1 : 0, lead.openingCandidate ? 1 : 0, lead.isNewOpening ? 1 : 0,
      lead.status || '库内', lead.notes || '', lead.lat ?? null, lead.lng ?? null);
    await this.addLeadKey(lead.dedupeKey, lead.leadId);
    return lead;
  }

  async updateLead(lead) {
    this.q(`UPDATE leads SET name=?,city=?,province=?,address=?,phones_json=?,sources_json=?,source_urls_json=?,
      opening_evidence=?,opening_status=?,opening_score=?,last_seen_at=?,last_run_id=?,seen_count=?,is_new=?,
      opening_candidate=?,is_new_opening=?,status=?,notes=?,lat=?,lng=? WHERE lead_id=?`).run(
      lead.name, lead.city || '', lead.province || '', lead.address || '',
      JSON.stringify(lead.phones || []), JSON.stringify(lead.sources || []), JSON.stringify(lead.sourceUrls || []),
      lead.openingEvidence || '', lead.openingStatus || '', lead.openingScore || 0, lead.lastSeenAt, lead.lastRunId || '',
      lead.seenCount || 1, lead.isNew ? 1 : 0, lead.openingCandidate ? 1 : 0, lead.isNewOpening ? 1 : 0,
      lead.status || '库内', lead.notes || '', lead.lat ?? null, lead.lng ?? null, lead.leadId);
    return lead;
  }

  async insertObservation(obs) {
    const r = this.q(`INSERT OR IGNORE INTO observations (
      obs_id,lead_id,run_id,source,source_item_id,name,city,province,address,phones_json,
      source_url,published_at,observed_at,snippet,opening_evidence,raw_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      obs.obsId, obs.leadId || '', obs.runId || '', obs.source, obs.sourceItemId, obs.name,
      obs.city || '', obs.province || '', obs.address || '', JSON.stringify(obs.phones || []),
      obs.sourceUrl || '', obs.publishedAt || '', obs.observedAt, obs.snippet || '',
      obs.openingEvidence || '', JSON.stringify(obs.raw || {}));
    return { inserted: Number(r.changes || 0) > 0 };
  }

  async getSourceItem(source, sourceItemId) {
    const row = this.q('SELECT * FROM source_items WHERE source=? AND source_item_id=?').get(source, sourceItemId);
    return row ? {
      source: row.source, sourceItemId: row.source_item_id, contentHash: row.content_hash,
      firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, leadId: row.lead_id || '',
    } : null;
  }

  async upsertSourceItem(item) {
    this.q(`INSERT INTO source_items (source,source_item_id,content_hash,first_seen_at,last_seen_at,lead_id)
            VALUES (?,?,?,?,?,?)
            ON CONFLICT(source,source_item_id) DO UPDATE SET
              content_hash=excluded.content_hash,
              last_seen_at=excluded.last_seen_at,
              lead_id=CASE WHEN excluded.lead_id<>'' THEN excluded.lead_id ELSE source_items.lead_id END`).run(
      item.source, item.sourceItemId, item.contentHash || '', item.firstSeenAt, item.lastSeenAt, item.leadId || '');
  }

  async upsertRunLead(runId, leadId, changeType, at = todayIso()) {
    this.q(`INSERT INTO run_leads (run_id,lead_id,change_type,created_at) VALUES (?,?,?,?)
            ON CONFLICT(run_id,lead_id) DO UPDATE SET
              change_type=CASE WHEN run_leads.change_type='created' THEN 'created' ELSE excluded.change_type END`).run(
      runId, leadId, changeType, at);
  }

  /** 渠道续爬游标：按 key 读取上次进度（首次运行返回 null）。 */
  async getCursor(key) {
    if (!key) return null;
    const row = this.q('SELECT state_json FROM source_cursors WHERE cursor_key=?').get(String(key));
    if (!row) return null;
    const v = parseJson(row.state_json, null);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  }

  async setCursor(key, state, at = todayIso()) {
    if (!key) return null;
    const cur = state && typeof state === 'object' ? state : {};
    this.q(`INSERT INTO source_cursors (cursor_key,state_json,updated_at) VALUES (?,?,?)
            ON CONFLICT(cursor_key) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at`)
      .run(String(key), JSON.stringify(cur), at);
    return cur;
  }

  async listCursors() {
    return this.q('SELECT cursor_key,state_json,updated_at FROM source_cursors ORDER BY cursor_key').all()
      .map((r) => ({ key: r.cursor_key, state: parseJson(r.state_json, {}), updatedAt: r.updated_at }));
  }

  async listRuns(limit = 20) {
    const n = Number(limit) || 0;
    const rows = n > 0
      ? this.q('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(n)
      : this.q('SELECT * FROM runs ORDER BY started_at DESC').all();
    return rows.map(runFromRow);
  }

  async getRun(runId) {
    if (!runId) return null;
    return runFromRow(this.q('SELECT * FROM runs WHERE run_id=?').get(runId));
  }

  _where(filters = {}) {
    const where = [];
    const params = [];
    if (filters.newOnly) where.push('l.is_new=1');
    if (filters.newOpeningOnly) where.push('l.is_new_opening=1');
    if (filters.openingOnly) where.push('l.opening_candidate=1');
    if (filters.hasPhone) where.push("l.phones_json<>'[]'");
    if (filters.province) { where.push('l.province=?'); params.push(normalizeProvince(filters.province)); }
    if (filters.city) { where.push('l.city=?'); params.push(normalizeCity(filters.city)); }
    if (filters.source) {
      where.push('EXISTS (SELECT 1 FROM observations o WHERE o.lead_id=l.lead_id AND o.source=?)');
      params.push(cleanText(filters.source).toLowerCase());
    }
    if (filters.runId) {
      where.push('EXISTS (SELECT 1 FROM run_leads rl WHERE rl.lead_id=l.lead_id AND rl.run_id=? AND rl.change_type=? )');
      params.push(filters.runId, 'created');
    }
    if (filters.since) { where.push('l.first_seen_at>=?'); params.push(filters.since); }
    if (filters.until) { where.push('l.first_seen_at<=?'); params.push(filters.until); }
    if (filters.search) {
      const s = `%${cleanText(filters.search)}%`;
      where.push('(l.name LIKE ? OR l.address LIKE ? OR l.phones_json LIKE ? OR l.city LIKE ?)');
      params.push(s, s, s, s);
    }
    return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  async listLeads(filters = {}) {
    const { sql, params } = this._where(filters);
    const order = filters.order || "CASE WHEN l.is_new_opening=1 THEN 0 WHEN l.is_new=1 THEN 1 WHEN l.opening_candidate=1 THEN 2 ELSE 3 END, l.first_seen_at DESC, l.name ASC";
    let q = `SELECT l.* FROM leads l ${sql} ORDER BY ${order}`;
    if (filters.limit != null && Number(filters.limit) > 0) {
      q += ' LIMIT ?'; params.push(Number(filters.limit));
      if (filters.offset) { q += ' OFFSET ?'; params.push(Number(filters.offset)); }
    }
    return this.q(q).all(...params).map(leadFromRow);
  }

  /** 检索比对：返回某次检索（run）相对检索前库内已有数据新出现的线索（run_leads.change_type='created'）。 */
  async listRunNewLeads(runId, limit = 0) {
    if (!runId) return [];
    return this.listLeads({ runId, limit });
  }

  async getStats() {
    const one = (sql, ...p) => this.q(sql).get(...p);
    const l = one(`SELECT COUNT(*) c,
      SUM(CASE WHEN is_new=1 THEN 1 ELSE 0 END) is_new,
      SUM(CASE WHEN opening_candidate=1 THEN 1 ELSE 0 END) opening,
      SUM(CASE WHEN is_new_opening=1 THEN 1 ELSE 0 END) new_opening,
      SUM(CASE WHEN phones_json<>'[]' THEN 1 ELSE 0 END) with_phone FROM leads`);
    const o = one('SELECT COUNT(*) c FROM observations');
    const s = one('SELECT COUNT(DISTINCT source) c FROM observations');
    const r = one('SELECT COUNT(*) c FROM runs');
    const last = this.q('SELECT * FROM runs ORDER BY started_at DESC LIMIT 1').get();
    return {
      leads: Number(l.c) || 0, newLeads: Number(l.is_new) || 0,
      openingCandidates: Number(l.opening) || 0, newOpenings: Number(l.new_opening) || 0,
      withPhone: Number(l.with_phone) || 0, observations: Number(o.c) || 0,
      sources: Number(s.c) || 0, runs: Number(r.c) || 0, lastRun: runFromRow(last) || null,
    };
  }

  async close() { if (this.db) { try { this.db.close(); } catch { /* */ } this.db = null; } }
}

class PgStore {
  constructor({ connectionString, Pool }) {
    this.kind = 'postgres';
    this.connectionString = connectionString;
    this.Pool = Pool;
    this.pool = null;
  }

  async init() {
    if (!this.Pool) {
      let pg;
      try { pg = await import('pg'); } catch (e) {
        throw new Error('使用 PostgreSQL 需要先安装 pg（npm install pg）。原因：' + e.message);
      }
      this.Pool = pg.Pool || (pg.default && pg.default.Pool);
    }
    this.pool = new this.Pool({ connectionString: this.connectionString, max: 3, idleTimeoutMillis: 5000, connectionTimeoutMillis: 8000 });
    await this.pool.query(POSTGRES_SCHEMA_SQL);
    await this.pool.query("ALTER TABLE leads ADD COLUMN IF NOT EXISTS opening_status TEXT NOT NULL DEFAULT ''");
    await this.backfillLeadKeys();
  }

  async backfillLeadKeys() {
    const r = await this.pool.query('SELECT lead_id,name,city,province FROM leads');
    for (const row of r.rows) {
      for (const k of dedupeKeys(row.name, row.city, row.province).slice(0, 1)) {
        await this.pool.query('INSERT INTO lead_keys (lookup_key,lead_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [k, row.lead_id]);
      }
    }
    const o = await this.pool.query("SELECT DISTINCT lead_id,name,city,province FROM observations WHERE lead_id<>''");
    for (const row of o.rows) {
      for (const k of dedupeKeys(row.name, row.city, row.province).slice(0, 1)) {
        await this.pool.query('INSERT INTO lead_keys (lookup_key,lead_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [k, row.lead_id]);
      }
    }
  }

  async startRun(run) {
    await this.pool.query(`INSERT INTO runs (run_id,source,mode,province,city,args_json,started_at,finished_at,status,stats_json)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
      run.runId, run.source || '', run.mode || 'incremental', run.province || '', run.city || '',
      JSON.stringify(run.args || {}), run.startedAt || todayIso(), run.finishedAt || '', run.status || 'running',
      JSON.stringify(run.stats || {}),
    ]);
    return run;
  }

  async finishRun(runId, status = 'finished', stats = {}) {
    await this.pool.query('UPDATE runs SET finished_at=$1,status=$2,stats_json=$3 WHERE run_id=$4',
      [todayIso(), status, JSON.stringify(stats || {}), runId]);
  }

  async findLeadByKeys(keys) {
    const list = [...new Set((keys || []).filter(Boolean))];
    if (!list.length) return null;
    let r = await this.pool.query(`SELECT * FROM leads WHERE dedupe_key = ANY($1::text[])
      ORDER BY first_seen_at ASC, lead_id ASC LIMIT 1`, [list]);
    if (!r.rows.length) {
      r = await this.pool.query(`SELECT l.* FROM leads l JOIN lead_keys k ON k.lead_id=l.lead_id
        WHERE k.lookup_key = ANY($1::text[]) ORDER BY l.first_seen_at ASC, l.lead_id ASC LIMIT 1`, [list]);
    }
    return leadFromRow(r.rows[0]);
  }

  async getLeadByDedupeKey(key) {
    return this.findLeadByKeys([key]);
  }

  async addLeadKey(key, leadId) {
    if (!key || !leadId) return;
    await this.pool.query('INSERT INTO lead_keys (lookup_key,lead_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [key, leadId]);
  }

  async getLeadById(id) {
    const r = await this.pool.query('SELECT * FROM leads WHERE lead_id=$1', [id]);
    return leadFromRow(r.rows[0]);
  }

  async insertLead(lead) {
    await this.pool.query(`INSERT INTO leads (
      lead_id,dedupe_key,name,city,province,address,phones_json,sources_json,source_urls_json,
      opening_evidence,opening_status,opening_score,first_seen_at,last_seen_at,first_run_id,last_run_id,
      first_source,seen_count,is_new,opening_candidate,is_new_opening,status,notes,lat,lng
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
    ON CONFLICT (dedupe_key) DO NOTHING`, [
      lead.leadId, lead.dedupeKey, lead.name, lead.city || '', lead.province || '', lead.address || '',
      JSON.stringify(lead.phones || []), JSON.stringify(lead.sources || []), JSON.stringify(lead.sourceUrls || []),
      lead.openingEvidence || '', lead.openingStatus || '', lead.openingScore || 0, lead.firstSeenAt, lead.lastSeenAt,
      lead.firstRunId || '', lead.lastRunId || '', lead.firstSource || '', lead.seenCount || 1,
      lead.isNew ? 1 : 0, lead.openingCandidate ? 1 : 0, lead.isNewOpening ? 1 : 0,
      lead.status || '库内', lead.notes || '', lead.lat ?? null, lead.lng ?? null,
    ]);
    await this.addLeadKey(lead.dedupeKey, lead.leadId);
    return lead;
  }

  async updateLead(lead) {
    await this.pool.query(`UPDATE leads SET name=$1,city=$2,province=$3,address=$4,phones_json=$5,
      sources_json=$6,source_urls_json=$7,opening_evidence=$8,opening_status=$9,opening_score=$10,last_seen_at=$11,
      last_run_id=$12,seen_count=$13,is_new=$14,opening_candidate=$15,is_new_opening=$16,status=$17,
      notes=$18,lat=$19,lng=$20 WHERE lead_id=$21`, [
      lead.name, lead.city || '', lead.province || '', lead.address || '', JSON.stringify(lead.phones || []),
      JSON.stringify(lead.sources || []), JSON.stringify(lead.sourceUrls || []), lead.openingEvidence || '',
      lead.openingStatus || '', lead.openingScore || 0, lead.lastSeenAt, lead.lastRunId || '', lead.seenCount || 1,
      lead.isNew ? 1 : 0, lead.openingCandidate ? 1 : 0, lead.isNewOpening ? 1 : 0, lead.status || '库内',
      lead.notes || '', lead.lat ?? null, lead.lng ?? null, lead.leadId,
    ]);
    return lead;
  }

  async insertObservation(obs) {
    const r = await this.pool.query(`INSERT INTO observations (
      obs_id,lead_id,run_id,source,source_item_id,name,city,province,address,phones_json,
      source_url,published_at,observed_at,snippet,opening_evidence,raw_json
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    ON CONFLICT (obs_id) DO NOTHING RETURNING obs_id`, [
      obs.obsId, obs.leadId || '', obs.runId || '', obs.source, obs.sourceItemId, obs.name,
      obs.city || '', obs.province || '', obs.address || '', JSON.stringify(obs.phones || []),
      obs.sourceUrl || '', obs.publishedAt || '', obs.observedAt, obs.snippet || '',
      obs.openingEvidence || '', JSON.stringify(obs.raw || {}),
    ]);
    return { inserted: r.rowCount > 0 };
  }

  async getSourceItem(source, sourceItemId) {
    const r = await this.pool.query('SELECT * FROM source_items WHERE source=$1 AND source_item_id=$2', [source, sourceItemId]);
    const row = r.rows[0];
    return row ? {
      source: row.source, sourceItemId: row.source_item_id, contentHash: row.content_hash,
      firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, leadId: row.lead_id || '',
    } : null;
  }

  async upsertSourceItem(item) {
    await this.pool.query(`INSERT INTO source_items (source,source_item_id,content_hash,first_seen_at,last_seen_at,lead_id)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT(source,source_item_id) DO UPDATE SET content_hash=EXCLUDED.content_hash,
        last_seen_at=EXCLUDED.last_seen_at,
        lead_id=CASE WHEN EXCLUDED.lead_id<>'' THEN EXCLUDED.lead_id ELSE source_items.lead_id END`, [
      item.source, item.sourceItemId, item.contentHash || '', item.firstSeenAt, item.lastSeenAt, item.leadId || '',
    ]);
  }

  async upsertRunLead(runId, leadId, changeType, at = todayIso()) {
    await this.pool.query(`INSERT INTO run_leads (run_id,lead_id,change_type,created_at) VALUES ($1,$2,$3,$4)
      ON CONFLICT(run_id,lead_id) DO UPDATE SET change_type=CASE WHEN run_leads.change_type='created' THEN 'created' ELSE EXCLUDED.change_type END`,
      [runId, leadId, changeType, at]);
  }

  /** 渠道续爬游标：按 key 读取上次进度（首次运行返回 null）。 */
  async getCursor(key) {
    if (!key) return null;
    const r = await this.pool.query('SELECT state_json FROM source_cursors WHERE cursor_key=$1', [String(key)]);
    const row = r.rows[0];
    if (!row) return null;
    const v = parseJson(row.state_json, null);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  }

  async setCursor(key, state, at = todayIso()) {
    if (!key) return null;
    const cur = state && typeof state === 'object' ? state : {};
    await this.pool.query(`INSERT INTO source_cursors (cursor_key,state_json,updated_at) VALUES ($1,$2,$3)
      ON CONFLICT(cursor_key) DO UPDATE SET state_json=EXCLUDED.state_json, updated_at=EXCLUDED.updated_at`,
      [String(key), JSON.stringify(cur), at]);
    return cur;
  }

  async listCursors() {
    const r = await this.pool.query('SELECT cursor_key,state_json,updated_at FROM source_cursors ORDER BY cursor_key');
    return r.rows.map((row) => ({ key: row.cursor_key, state: parseJson(row.state_json, {}), updatedAt: row.updated_at }));
  }

  async listRuns(limit = 20) {
    const n = Number(limit) || 0;
    const r = n > 0
      ? await this.pool.query('SELECT * FROM runs ORDER BY started_at DESC LIMIT $1', [n])
      : await this.pool.query('SELECT * FROM runs ORDER BY started_at DESC');
    return r.rows.map(runFromRow);
  }

  async getRun(runId) {
    if (!runId) return null;
    const r = await this.pool.query('SELECT * FROM runs WHERE run_id=$1', [runId]);
    return runFromRow(r.rows[0]);
  }

  async listLeads(filters = {}) {
    const where = [];
    const p = [];
    // Build placeholders explicitly to avoid ambiguity.
    const w = [];
    const vals = [];
    const ph = (v) => { vals.push(v); return `$${vals.length}`; };
    if (filters.newOnly) w.push('l.is_new=1');
    if (filters.newOpeningOnly) w.push('l.is_new_opening=1');
    if (filters.openingOnly) w.push('l.opening_candidate=1');
    if (filters.hasPhone) w.push("l.phones_json<>'[]'");
    if (filters.province) w.push(`l.province=${ph(normalizeProvince(filters.province))}`);
    if (filters.city) w.push(`l.city=${ph(normalizeCity(filters.city))}`);
    if (filters.source) w.push(`EXISTS (SELECT 1 FROM observations o WHERE o.lead_id=l.lead_id AND o.source=${ph(cleanText(filters.source).toLowerCase())})`);
    if (filters.runId) w.push(`EXISTS (SELECT 1 FROM run_leads rl WHERE rl.lead_id=l.lead_id AND rl.run_id=${ph(filters.runId)} AND rl.change_type='created')`);
    if (filters.since) w.push(`l.first_seen_at>=${ph(filters.since)}`);
    if (filters.until) w.push(`l.first_seen_at<=${ph(filters.until)}`);
    if (filters.search) {
      const s = ph(`%${cleanText(filters.search)}%`);
      w.push(`(l.name ILIKE ${s} OR l.address ILIKE ${s} OR l.phones_json LIKE ${s} OR l.city ILIKE ${s})`);
    }
    const order = filters.order || "CASE WHEN l.is_new_opening=1 THEN 0 WHEN l.is_new=1 THEN 1 WHEN l.opening_candidate=1 THEN 2 ELSE 3 END, l.first_seen_at DESC, l.name ASC";
    let q = `SELECT l.* FROM leads l ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY ${order}`;
    if (filters.limit != null && Number(filters.limit) > 0) {
      q += ` LIMIT ${ph(Number(filters.limit))}`;
      if (filters.offset) q += ` OFFSET ${ph(Number(filters.offset))}`;
    }
    const r = await this.pool.query(q, vals);
    return r.rows.map(leadFromRow);
  }

  /** 检索比对：返回某次检索（run）相对检索前库内已有数据新出现的线索（run_leads.change_type='created'）。 */
  async listRunNewLeads(runId, limit = 0) {
    if (!runId) return [];
    return this.listLeads({ runId, limit });
  }

  async getStats() {
    const q = async (sql, p = []) => (await this.pool.query(sql, p)).rows[0];
    const l = await q(`SELECT COUNT(*) c,
      SUM(CASE WHEN is_new=1 THEN 1 ELSE 0 END) is_new,
      SUM(CASE WHEN opening_candidate=1 THEN 1 ELSE 0 END) opening,
      SUM(CASE WHEN is_new_opening=1 THEN 1 ELSE 0 END) new_opening,
      SUM(CASE WHEN phones_json<>'[]' THEN 1 ELSE 0 END) with_phone FROM leads`);
    const o = await q('SELECT COUNT(*) c FROM observations');
    const s = await q('SELECT COUNT(DISTINCT source) c FROM observations');
    const r = await q('SELECT COUNT(*) c FROM runs');
    const last = await q('SELECT * FROM runs ORDER BY started_at DESC LIMIT 1');
    return {
      leads: Number(l.c) || 0, newLeads: Number(l.is_new) || 0,
      openingCandidates: Number(l.opening) || 0, newOpenings: Number(l.new_opening) || 0,
      withPhone: Number(l.with_phone) || 0, observations: Number(o.c) || 0,
      sources: Number(s.c) || 0, runs: Number(r.c) || 0, lastRun: runFromRow(last) || null,
    };
  }

  async close() { if (this.pool) { try { await this.pool.end(); } catch { /* */ } this.pool = null; } }
}

export async function createStore({ dataDir, databaseUrl = '' } = {}) {
  const url = databaseUrl || process.env.DATABASE_URL || '';
  if (/^postgres(ql)?:\/\//i.test(url)) {
    const store = new PgStore({ connectionString: url });
    await store.init();
    return store;
  }
  const dbPath = path.join(dataDir, 'leads.sqlite');
  const store = new SqliteStore({ dbPath });
  await store.init();
  return store;
}

function writeArr(...arrays) {
  return uniqueStrings(arrays.flat().filter(Boolean));
}

/**
 * 将一条观察记录规范化并写入线索库。
 * 查重维度：城市（缺失时省份）+ 归一化名称。
 * 第一次见到写入线索；之后只补字段、加来源、合并电话，不覆盖首次发现时间。
 */
export async function ingestObservation(store, raw, ctx = {}) {
  const now = ctx.now || todayIso();
  const runId = ctx.runId || '';
  const mode = ctx.mode || 'incremental';
  const name = cleanText(raw.name || raw.hotelName || raw.title);
  if (!name) return { skipped: true, reason: 'missing name' };
  const city = normalizeCity(raw.city || raw.cityName || '');
  const province = normalizeProvince(raw.province || raw.provinceName || '');
  const source = cleanText(raw.source || ctx.source || 'import').toLowerCase() || 'import';
  const sourceItemId = cleanText(raw.sourceItemId || raw.id || raw.hotelId || raw.itemId || '')
    || idOf('item', source, raw.sourceUrl || raw.url || '', name, city);
  const sourceUrl = cleanText(raw.sourceUrl || raw.url || raw.link || '');
  const snippet = cleanText(raw.snippet || raw.description || raw.desc || raw.summary || '');
  let phones = phonesFrom(raw.phones ?? raw.phone ?? raw.tel);
  if (!phones.length) phones = extractPhones(name, snippet);
  const explicitEvidence = cleanText(raw.openingEvidence || '');
  const dateText = cleanText(raw.openTime || raw.openingDate || raw.startDate || raw.opening_date || '');
  const info = classifyOpening([name, snippet].filter(Boolean).join(' '), {
    now: new Date(now),
    explicitDate: dateText,
  });
  const openingStatus = cleanText(raw.openingStatus || raw.opening_status || '') || info.status;
  let openingEvidence = explicitEvidence || (info.status === 'unknown' ? '' : info.evidence);
  if (raw.hasOpeningEvidence === false) { openingEvidence = ''; }
  const openingScore = openingStatus === 'opened' ? 100 : (openingStatus === 'unknown' ? 0 : Number(info.score) || 50);
  const openingCandidate = openingStatus === 'opened' ? 1 : 0;
  const keys = dedupeKeys(name, city, province);
  const key = keys[0] || dedupeKey(name, city, province);
  let lead = await store.findLeadByKeys(keys);
  const created = !lead;

  if (created) {
    const isNew = mode === 'baseline' ? 0 : 1;
    lead = {
      leadId: idOf('lead', key),
      dedupeKey: key,
      name,
      city,
      province,
      address: cleanText(raw.address || ''),
      phones,
      sources: [source],
      sourceUrls: sourceUrl ? [sourceUrl] : [],
      openingEvidence,
      openingStatus: openingCandidate ? 'opened' : openingStatus,
      openingScore,
      firstSeenAt: now,
      lastSeenAt: now,
      firstRunId: runId,
      lastRunId: runId,
      firstSource: source,
      seenCount: 1,
      isNew,
      openingCandidate,
      isNewOpening: isNew && openingCandidate ? 1 : 0,
      status: statusOf(isNew, openingCandidate),
      notes: cleanText(raw.notes || ''),
      lat: raw.lat != null && raw.lat !== '' ? Number(raw.lat) : null,
      lng: raw.lng != null && raw.lng !== '' ? Number(raw.lng) : null,
    };
    await store.insertLead(lead);
  } else {
    lead.name = lead.name || name;
    lead.city = lead.city || city;
    lead.province = lead.province || province;
    lead.address = lead.address || cleanText(raw.address || '');
    lead.phones = writeArr(lead.phones, phones);
    lead.sources = writeArr(lead.sources, [source]);
    lead.sourceUrls = writeArr(lead.sourceUrls, [sourceUrl]);
    if (openingStatus !== 'unknown') {
      if (!lead.openingEvidence) lead.openingEvidence = openingEvidence;
      if (!lead.openingStatus || openingStatus === 'opened') lead.openingStatus = openingStatus;
      lead.openingScore = Math.max(Number(lead.openingScore) || 0, openingScore);
      if (openingCandidate) lead.openingCandidate = 1;
    }
    if (lead.lat == null && raw.lat != null && raw.lat !== '') lead.lat = Number(raw.lat);
    if (lead.lng == null && raw.lng != null && raw.lng !== '') lead.lng = Number(raw.lng);
    lead.lastSeenAt = lead.lastSeenAt && lead.lastSeenAt > now ? lead.lastSeenAt : now;
    lead.lastRunId = runId;
    lead.isNewOpening = lead.isNew && lead.openingCandidate ? 1 : 0;
    lead.status = statusOf(lead.isNew, lead.openingCandidate);
  }

  if (!created) await store.addLeadKey(key, lead.leadId);

  const observation = {
    obsId: idOf('obs', runId, source, sourceItemId),
    leadId: lead.leadId, runId, source, sourceItemId, name, city, province,
    address: cleanText(raw.address || ''), phones, sourceUrl,
    publishedAt: cleanText(raw.publishedAt || raw.published_at || ''),
    observedAt: now, snippet, openingEvidence,
    raw: raw.raw || raw,
  };
  const ins = await store.insertObservation(observation);
  if (ins.inserted) {
    if (!created) {
      lead.seenCount = (Number(lead.seenCount) || 0) + 1;
      await store.updateLead(lead);
    }
  }
  const contentHash = crypto.createHash('sha1')
    .update(JSON.stringify([name, city, addressOf(raw), phones, sourceUrl, openingEvidence, snippet]))
    .digest('hex');
  const existingItem = await store.getSourceItem(source, sourceItemId);
  await store.upsertSourceItem({
    source, sourceItemId, contentHash,
    firstSeenAt: existingItem ? existingItem.firstSeenAt : now,
    lastSeenAt: now, leadId: lead.leadId,
  });
  if (runId) {
    const changeType = created ? 'created' : (existingItem && existingItem.contentHash !== contentHash ? 'updated' : 'seen');
    await store.upsertRunLead(runId, lead.leadId, changeType, now);
  }
  return { skipped: false, created, isNew: !!lead.isNew, openingCandidate: !!lead.openingCandidate, lead };
}

function addressOf(raw) {
  return cleanText(raw.address || '');
}

export function summarizeLeadForConsole(lead) {
  return `${lead.name} | ${lead.province || ''}${lead.city || ''} | 电话:${(lead.phones || []).join('/') || '无'} | ${lead.status} | 来源:${(lead.sources || []).join(',')}`;
}
