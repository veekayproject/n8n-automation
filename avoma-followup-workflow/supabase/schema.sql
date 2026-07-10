-- ============================================================
-- Avoma → OpenAI → Slack → Outlook Follow-Up Workflow
-- Postgres / Supabase schema
-- ============================================================
-- Run in the Supabase SQL editor, or applied automatically by the
-- companion service on boot (service/src/db.js runs migrations).
-- ============================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ============================================================
-- ae_accounts
-- Maps a meeting owner (AE) to their Slack + Outlook identities.
-- Auto-provisioned on first Outlook OAuth connect; Slack resolved by email.
-- ============================================================
CREATE TABLE IF NOT EXISTS ae_accounts (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  avoma_owner_email TEXT NOT NULL UNIQUE,          -- meeting owner email from Avoma
  display_name      TEXT,
  first_name        TEXT,
  title             TEXT DEFAULT 'Account Executive',
  slack_user_id     TEXT,                          -- resolved via Slack users.lookupByEmail
  outlook_upn       TEXT,                          -- AE's Microsoft UPN / primary SMTP
  outlook_connected BOOLEAN DEFAULT FALSE,
  is_active         BOOLEAN DEFAULT TRUE,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ae_accounts_slack ON ae_accounts (slack_user_id);

-- ============================================================
-- oauth_tokens
-- Per-AE Outlook refresh tokens (encrypted at rest, AES-256-GCM).
-- Access tokens are minted on demand and NEVER stored.
-- ============================================================
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  ae_account_id      UUID NOT NULL REFERENCES ae_accounts(id) ON DELETE CASCADE,
  provider           TEXT NOT NULL DEFAULT 'microsoft',
  refresh_token_enc  TEXT NOT NULL,                -- base64(iv:tag:ciphertext)
  scope              TEXT,
  account_upn        TEXT,
  expires_at         TIMESTAMPTZ,                  -- of the last access token (informational)
  revoked            BOOLEAN DEFAULT FALSE,
  created_at         TIMESTAMPTZ DEFAULT NOW(),
  updated_at         TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (ae_account_id, provider)
);

-- ============================================================
-- followups
-- One row per Avoma meeting. The meeting_uuid UNIQUE constraint is the
-- dedupe / single-processing guarantee. Holds draft + final edited email.
-- ============================================================
CREATE TABLE IF NOT EXISTS followups (
  id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  -- meeting identity (dedupe key)
  meeting_uuid         TEXT NOT NULL UNIQUE,        -- Avoma meeting UUID
  meeting_title        TEXT,
  meeting_start        TIMESTAMPTZ,
  meeting_url          TEXT,                        -- Avoma recording link

  -- ownership
  ae_account_id        UUID REFERENCES ae_accounts(id),
  owner_email          TEXT,                        -- Avoma meeting owner
  owner_name           TEXT,

  -- prospect
  prospect_name        TEXT,
  prospect_email       TEXT,
  prospect_company     TEXT,
  external_participants JSONB DEFAULT '[]',         -- [{name,email,company,title}]

  -- classification / routing
  is_external          BOOLEAN,
  call_sequence        INTEGER,                     -- 1 = first/discovery
  reply_mode           TEXT,                        -- new_email | reply_in_thread
  outlook_thread_id    TEXT,                        -- conversationId when replying
  pricing_discussed    BOOLEAN,
  template_used        TEXT,                        -- pricing_discussed | pricing_not_discussed

  -- generated draft
  draft_subject        TEXT,
  draft_body_html      TEXT,
  draft_meta           JSONB DEFAULT '{}',          -- used_points, warnings, model, etc.

  -- final edited email (after AE review)
  final_subject        TEXT,
  final_body_html      TEXT,
  final_to             JSONB DEFAULT '[]',
  final_cc             JSONB DEFAULT '[]',
  final_bcc            JSONB DEFAULT '[]',

  -- crm linkage
  hubspot_contact_id   TEXT,
  hubspot_company_id   TEXT,
  hubspot_deal_id      TEXT,
  crm_record_url       TEXT,

  -- outlook / slack references
  outlook_message_id   TEXT,                        -- id of sent message or saved draft
  outlook_web_link     TEXT,
  slack_channel        TEXT,                        -- DM channel id
  slack_message_ts     TEXT,                        -- ts of the review message

  -- state
  status               TEXT NOT NULL DEFAULT 'processing',
    -- processing | draft_created | awaiting_review | edited | needs_attention
    -- | sending | sent | drafting | draft_saved | send_failed | draft_failed | cancelled
  action_taken_by      TEXT,                        -- slack user id who approved/sent
  action_taken_at      TIMESTAMPTZ,
  sent_at              TIMESTAMPTZ,
  error_detail         TEXT,

  created_at           TIMESTAMPTZ DEFAULT NOW(),
  updated_at           TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_followups_status  ON followups (status);
CREATE INDEX IF NOT EXISTS idx_followups_owner   ON followups (owner_email);
CREATE INDEX IF NOT EXISTS idx_followups_created ON followups (created_at);

-- ============================================================
-- attachments
-- Files the AE uploads in the Slack modal, staged before the Outlook send.
-- ============================================================
CREATE TABLE IF NOT EXISTS attachments (
  id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  followup_id    UUID NOT NULL REFERENCES followups(id) ON DELETE CASCADE,
  file_name      TEXT NOT NULL,
  content_type   TEXT,
  size_bytes     BIGINT,
  slack_file_id  TEXT,                              -- source Slack file
  storage_ref    TEXT,                              -- local path / object key of staged bytes
  created_at     TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_attachments_followup ON attachments (followup_id);

-- ============================================================
-- audit_log
-- Append-only record of every state transition and side effect.
-- ============================================================
CREATE TABLE IF NOT EXISTS audit_log (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  followup_id  UUID REFERENCES followups(id) ON DELETE CASCADE,
  meeting_uuid TEXT,
  event        TEXT NOT NULL,           -- e.g. draft_created, edited, sent, send_failed, hubspot_logged
  actor        TEXT,                    -- system | slack_user_id | ae email
  status_from  TEXT,
  status_to    TEXT,
  detail       JSONB DEFAULT '{}',      -- snapshot / error / message
  created_at   TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_followup ON audit_log (followup_id);
CREATE INDEX IF NOT EXISTS idx_audit_meeting  ON audit_log (meeting_uuid);
CREATE INDEX IF NOT EXISTS idx_audit_event    ON audit_log (event);

-- ============================================================
-- updated_at trigger
-- ============================================================
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ae_accounts','oauth_tokens','followups'] LOOP
    EXECUTE format(
      'DROP TRIGGER IF EXISTS trg_%1$s_updated ON %1$s;
       CREATE TRIGGER trg_%1$s_updated BEFORE UPDATE ON %1$s
       FOR EACH ROW EXECUTE FUNCTION set_updated_at();', t);
  END LOOP;
END $$;
