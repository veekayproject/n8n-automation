-- ============================================================
-- Company Intelligence Platform - Supabase Schema
-- ============================================================
-- Run this in the Supabase SQL Editor to initialize the database.
-- All tables use UUID primary keys and created_at/updated_at timestamps.
-- Row Level Security (RLS) is enabled on all tables.
-- ============================================================

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ============================================================
-- TABLE: companies
-- Master list of companies being tracked
-- ============================================================
CREATE TABLE IF NOT EXISTS companies (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  domain          TEXT NOT NULL UNIQUE,           -- e.g. "acme.com"
  name            TEXT NOT NULL,
  ticker          TEXT,                            -- NYSE/NASDAQ ticker if public
  explorium_id    TEXT UNIQUE,                     -- Explorium internal company ID
  industry        TEXT,
  sub_industry    TEXT,
  employee_count  INTEGER,
  hq_country      TEXT DEFAULT 'US',
  hq_city         TEXT,
  is_active       BOOLEAN DEFAULT TRUE,
  tracking_tier   INTEGER DEFAULT 1,               -- 1=high priority, 2=medium, 3=low
  last_synced_at  TIMESTAMPTZ,
  metadata        JSONB DEFAULT '{}',              -- arbitrary extra fields
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_companies_domain        ON companies (domain);
CREATE INDEX idx_companies_explorium_id  ON companies (explorium_id);
CREATE INDEX idx_companies_is_active     ON companies (is_active);
CREATE INDEX idx_companies_tracking_tier ON companies (tracking_tier);

-- ============================================================
-- TABLE: signals
-- Raw signal data as received from Explorium or other sources
-- One row per signal event; deduplication via signal_hash
-- ============================================================
CREATE TABLE IF NOT EXISTS signals (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  signal_type     TEXT NOT NULL,                   -- 'leadership_change' | 'funding' | 'acquisition' | 'press_release' | 'filing' | 'linkedin_post'
  source          TEXT NOT NULL,                   -- 'explorium' | 'linkedin' | 'sec' | 'google_news' | 'manual'
  source_url      TEXT,
  signal_hash     TEXT NOT NULL UNIQUE,            -- SHA-256 of (company_id + signal_type + canonical_key) prevents duplicates
  raw_data        JSONB NOT NULL,                  -- Full raw API response payload
  normalized_data JSONB,                           -- Cleaned/normalized version
  event_date      DATE,                            -- When the event actually occurred
  is_processed    BOOLEAN DEFAULT FALSE,
  is_alerted      BOOLEAN DEFAULT FALSE,
  processing_error TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_signals_company_id   ON signals (company_id);
CREATE INDEX idx_signals_signal_type  ON signals (signal_type);
CREATE INDEX idx_signals_signal_hash  ON signals (signal_hash);
CREATE INDEX idx_signals_is_processed ON signals (is_processed);
CREATE INDEX idx_signals_is_alerted   ON signals (is_alerted);
CREATE INDEX idx_signals_event_date   ON signals (event_date DESC);
CREATE INDEX idx_signals_created_at   ON signals (created_at DESC);

-- ============================================================
-- TABLE: events
-- Processed, enriched events derived from signals
-- These are the canonical business events used for alerting
-- ============================================================
CREATE TABLE IF NOT EXISTS events (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  signal_id       UUID REFERENCES signals(id) ON DELETE SET NULL,
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  event_type      TEXT NOT NULL,                   -- 'new_executive' | 'executive_departure' | 'funding_round' | 'acquisition' | 'merger' | 'ipo' | 'press_release' | 'sec_filing' | 'partnership' | 'linkedin_post'
  event_subtype   TEXT,                            -- e.g. 'cro_hire' | 'series_a' | 'hostile_takeover'
  title           TEXT NOT NULL,
  summary         TEXT,                            -- AI-generated summary
  importance_score INTEGER DEFAULT 50,             -- 0-100; 100 = highest importance
  confidence_score INTEGER DEFAULT 80,             -- 0-100; AI confidence in classification
  event_date      DATE,
  entity_name     TEXT,                            -- Person or org name involved
  entity_role     TEXT,                            -- e.g. "Chief Revenue Officer"
  previous_value  JSONB,                           -- What was there before (for change detection)
  new_value       JSONB,                           -- What changed to
  source_urls     TEXT[],
  tags            TEXT[],
  is_duplicate    BOOLEAN DEFAULT FALSE,
  duplicate_of    UUID REFERENCES events(id),
  metadata        JSONB DEFAULT '{}',
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_events_company_id       ON events (company_id);
CREATE INDEX idx_events_event_type       ON events (event_type);
CREATE INDEX idx_events_importance_score ON events (importance_score DESC);
CREATE INDEX idx_events_event_date       ON events (event_date DESC);
CREATE INDEX idx_events_is_duplicate     ON events (is_duplicate);
CREATE INDEX idx_events_created_at       ON events (created_at DESC);

-- ============================================================
-- TABLE: alerts
-- Outbound notifications generated from events
-- Tracks what was sent, to whom, and when
-- ============================================================
CREATE TABLE IF NOT EXISTS alerts (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  event_id        UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  channel         TEXT NOT NULL,                   -- 'slack' | 'email' | 'replit_webhook' | 'webhook'
  recipient       TEXT,                            -- Slack channel, email address, webhook URL
  status          TEXT DEFAULT 'pending',          -- 'pending' | 'sent' | 'failed' | 'suppressed'
  payload         JSONB,                           -- Full alert payload sent
  sent_at         TIMESTAMPTZ,
  error_message   TEXT,
  retry_count     INTEGER DEFAULT 0,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_alerts_event_id   ON alerts (event_id);
CREATE INDEX idx_alerts_company_id ON alerts (company_id);
CREATE INDEX idx_alerts_status     ON alerts (status);
CREATE INDEX idx_alerts_channel    ON alerts (channel);

-- ============================================================
-- TABLE: api_usage
-- Track Explorium API call counts for cost/rate-limit control
-- ============================================================
CREATE TABLE IF NOT EXISTS api_usage (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  provider        TEXT NOT NULL DEFAULT 'explorium',
  endpoint        TEXT NOT NULL,
  company_id      UUID REFERENCES companies(id) ON DELETE SET NULL,
  workflow_name   TEXT,
  response_code   INTEGER,
  credits_used    NUMERIC(10,2) DEFAULT 0,
  response_ms     INTEGER,
  is_cached       BOOLEAN DEFAULT FALSE,
  called_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_api_usage_provider  ON api_usage (provider);
CREATE INDEX idx_api_usage_called_at ON api_usage (called_at DESC);

-- ============================================================
-- TABLE: signal_cache
-- Cache layer to avoid duplicate API calls within TTL window
-- ============================================================
CREATE TABLE IF NOT EXISTS signal_cache (
  cache_key       TEXT PRIMARY KEY,               -- hash of (endpoint + params)
  company_id      UUID REFERENCES companies(id) ON DELETE CASCADE,
  signal_type     TEXT,
  cached_data     JSONB NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_signal_cache_expires_at  ON signal_cache (expires_at);
CREATE INDEX idx_signal_cache_company_id  ON signal_cache (company_id);

-- ============================================================
-- TABLE: workflow_runs
-- Audit log for n8n workflow executions
-- ============================================================
CREATE TABLE IF NOT EXISTS workflow_runs (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  workflow_name   TEXT NOT NULL,
  run_type        TEXT DEFAULT 'scheduled',        -- 'scheduled' | 'manual' | 'triggered'
  companies_processed INTEGER DEFAULT 0,
  signals_found   INTEGER DEFAULT 0,
  events_created  INTEGER DEFAULT 0,
  alerts_sent     INTEGER DEFAULT 0,
  errors_count    INTEGER DEFAULT 0,
  status          TEXT DEFAULT 'running',          -- 'running' | 'completed' | 'failed' | 'partial'
  error_log       JSONB DEFAULT '[]',
  started_at      TIMESTAMPTZ DEFAULT NOW(),
  completed_at    TIMESTAMPTZ
);

CREATE INDEX idx_workflow_runs_workflow_name ON workflow_runs (workflow_name);
CREATE INDEX idx_workflow_runs_started_at    ON workflow_runs (started_at DESC);

-- ============================================================
-- FUNCTIONS & TRIGGERS
-- ============================================================

-- Auto-update updated_at on all tables
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_companies_updated_at   BEFORE UPDATE ON companies   FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER trg_signals_updated_at     BEFORE UPDATE ON signals     FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER trg_events_updated_at      BEFORE UPDATE ON events      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER trg_alerts_updated_at      BEFORE UPDATE ON alerts      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Function: expire old cache entries (call via pg_cron or n8n scheduled job)
CREATE OR REPLACE FUNCTION purge_expired_cache()
RETURNS INTEGER AS $$
DECLARE
  deleted_count INTEGER;
BEGIN
  DELETE FROM signal_cache WHERE expires_at < NOW();
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

-- Function: compute signal_hash to prevent duplicates
-- Use in n8n Code node: pass company_id + signal_type + unique_key
CREATE OR REPLACE FUNCTION compute_signal_hash(
  p_company_id TEXT,
  p_signal_type TEXT,
  p_unique_key TEXT
)
RETURNS TEXT AS $$
BEGIN
  RETURN encode(
    digest(p_company_id || '::' || p_signal_type || '::' || p_unique_key, 'sha256'),
    'hex'
  );
END;
$$ LANGUAGE plpgsql;

-- ============================================================
-- ROW LEVEL SECURITY
-- ============================================================
ALTER TABLE companies     ENABLE ROW LEVEL SECURITY;
ALTER TABLE signals       ENABLE ROW LEVEL SECURITY;
ALTER TABLE events        ENABLE ROW LEVEL SECURITY;
ALTER TABLE alerts        ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_usage     ENABLE ROW LEVEL SECURITY;
ALTER TABLE signal_cache  ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_runs ENABLE ROW LEVEL SECURITY;

-- Service role bypasses RLS (used by n8n with service_role key)
-- Anon role (Replit frontend) gets read-only access to companies/events/alerts
CREATE POLICY "anon_read_companies" ON companies     FOR SELECT TO anon USING (true);
CREATE POLICY "anon_read_events"    ON events        FOR SELECT TO anon USING (true);
CREATE POLICY "anon_read_alerts"    ON alerts        FOR SELECT TO anon USING (true);

-- ============================================================
-- SEED: example company (remove before production)
-- ============================================================
INSERT INTO companies (name, domain, industry, tracking_tier)
VALUES ('Acme Corporation', 'acme.com', 'Technology', 1)
ON CONFLICT (domain) DO NOTHING;
