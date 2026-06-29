-- ============================================================
-- AI SDR Pipeline — Supabase Schema
-- Run this in Supabase SQL Editor before importing workflows.
-- ============================================================

-- Pipeline run log (one row per Mon/Thu scheduled run)
CREATE TABLE IF NOT EXISTS sdr_pipeline_runs (
  id              TEXT PRIMARY KEY,                         -- n8n execution ID
  triggered_by    TEXT NOT NULL DEFAULT 'scheduled',        -- 'scheduled' | 'manual'
  status          TEXT NOT NULL DEFAULT 'running',          -- 'running' | 'completed' | 'failed'
  signals_scanned INTEGER DEFAULT 0,
  candidates_found INTEGER DEFAULT 0,
  geo_blocked     INTEGER DEFAULT 0,
  qualified       INTEGER DEFAULT 0,
  disqualified    INTEGER DEFAULT 0,
  emails_generated INTEGER DEFAULT 0,
  review_passed   INTEGER DEFAULT 0,
  review_failed   INTEGER DEFAULT 0,
  auto_pushed     INTEGER DEFAULT 0,
  queued_review   INTEGER DEFAULT 0,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ
);

-- Candidate leads discovered from signals
CREATE TABLE IF NOT EXISTS sdr_candidates (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id              TEXT REFERENCES sdr_pipeline_runs(id),
  dedup_key           TEXT UNIQUE,                          -- email or linkedin_url used for dedup

  -- Signal that triggered discovery
  signal_type         TEXT NOT NULL,                        -- 'hiring' | 'leadership_change' | 'funding' | 'linkedin_engagement'
  signal_details      JSONB,                                -- raw signal context passed to email gen

  -- Contact info (from signal or enrichment)
  first_name          TEXT,
  last_name           TEXT,
  email               TEXT,
  linkedin_url        TEXT,
  title               TEXT,
  seniority           TEXT,                                 -- 'c_suite' | 'vp' | 'director' | 'head' | 'manager'

  -- Company info
  company_name        TEXT,
  company_domain      TEXT,
  company_size_range  TEXT,
  company_type        TEXT,
  company_description TEXT,
  country             TEXT,

  -- Qualification
  qualified           BOOLEAN,
  disqualification_reason TEXT,
  icp_gate_details    JSONB,

  -- Enrichment (from Apollo people_match)
  apollo_person_id    TEXT,
  enriched_data       JSONB,
  has_valid_email     BOOLEAN DEFAULT FALSE,
  has_linkedin        BOOLEAN DEFAULT FALSE,

  -- Processing state
  status              TEXT DEFAULT 'new',                   -- 'new' | 'qualified' | 'disqualified' | 'enriched' | 'email_generated' | 'review_passed' | 'review_failed' | 'pushed' | 'queued'
  processed_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ DEFAULT NOW()
);

-- Generated + reviewed emails
CREATE TABLE IF NOT EXISTS sdr_emails (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id    UUID REFERENCES sdr_candidates(id) ON DELETE CASCADE,
  run_id          TEXT,

  subject         TEXT,
  body            TEXT,
  angle           TEXT,                                     -- 'funding' | 'hiring' | 'leadership_change' | 'linkedin_engagement'
  subject_style   TEXT,                                     -- 'work' | 'personal'
  body_style      TEXT,                                     -- 'priorities' | 'personal'
  word_count      INTEGER,

  review_passed   BOOLEAN,
  review_failures JSONB,                                    -- array of failure strings if any
  generation_attempt INTEGER DEFAULT 1,

  status          TEXT DEFAULT 'draft',                     -- 'draft' | 'review_passed' | 'review_failed' | 'sent' | 'discarded'
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- Manual approval queue (Director / Head / Manager seniority leads)
CREATE TABLE IF NOT EXISTS sdr_approval_queue (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id    UUID REFERENCES sdr_candidates(id) ON DELETE CASCADE,
  email_id        UUID REFERENCES sdr_emails(id),
  run_id          TEXT,

  -- Snapshot for reviewer (so they don't need to join)
  contact_name    TEXT,
  contact_title   TEXT,
  company_name    TEXT,
  signal_type     TEXT,
  email_subject   TEXT,
  email_body      TEXT,
  email_word_count INTEGER,

  status          TEXT DEFAULT 'pending',                   -- 'pending' | 'approved' | 'rejected'
  reviewer_notes  TEXT,
  reviewed_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- Apollo push log (tracks what was pushed and when)
CREATE TABLE IF NOT EXISTS sdr_apollo_pushes (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id        UUID REFERENCES sdr_candidates(id),
  email_id            UUID REFERENCES sdr_emails(id),
  queue_id            UUID REFERENCES sdr_approval_queue(id),

  apollo_contact_id   TEXT,
  apollo_sequence_id  TEXT,
  push_method         TEXT,                                 -- 'auto_push' | 'approved'
  push_status         TEXT DEFAULT 'pending',               -- 'pending' | 'success' | 'failed'
  error_details       JSONB,

  pushed_at           TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_sdr_candidates_run_id       ON sdr_candidates(run_id);
CREATE INDEX IF NOT EXISTS idx_sdr_candidates_status       ON sdr_candidates(status);
CREATE INDEX IF NOT EXISTS idx_sdr_candidates_dedup_key    ON sdr_candidates(dedup_key);
CREATE INDEX IF NOT EXISTS idx_sdr_emails_candidate_id     ON sdr_emails(candidate_id);
CREATE INDEX IF NOT EXISTS idx_sdr_approval_queue_status   ON sdr_approval_queue(status);
CREATE INDEX IF NOT EXISTS idx_sdr_approval_queue_created  ON sdr_approval_queue(created_at DESC);

-- ============================================================
-- PHASE 2 EXTENSION POINT
-- When Vieu's internal platform API is available, add a column:
--   ALTER TABLE sdr_candidates ADD COLUMN vieu_connection_data JSONB;
-- And populate it during the enrichment step by calling:
--   GET https://[vieu-internal-api]/connections?person=<linkedin_url>
-- to get connection count, strength, and introducer names.
-- This drives the "named introducer" personalization variant.
-- ============================================================
