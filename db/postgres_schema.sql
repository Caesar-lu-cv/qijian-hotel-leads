-- 酒店线索发现系统 PostgreSQL 表结构（设置 DATABASE_URL=postgres://... 后自动创建）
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
CREATE INDEX IF NOT EXISTS idx_leads_city ON leads(city);
CREATE INDEX IF NOT EXISTS idx_leads_province ON leads(province);
CREATE INDEX IF NOT EXISTS idx_leads_new ON leads(is_new);
CREATE INDEX IF NOT EXISTS idx_leads_opening ON leads(opening_candidate);
CREATE INDEX IF NOT EXISTS idx_observations_lead ON observations(lead_id);
CREATE INDEX IF NOT EXISTS idx_observations_source ON observations(source);
CREATE INDEX IF NOT EXISTS idx_lead_keys_lead ON lead_keys(lead_id);
