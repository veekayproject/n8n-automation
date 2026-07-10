// Data access + state machine for followups, ae_accounts, oauth_tokens, attachments.
import { query } from '../db.js';
import { audit } from './audit.js';

// ---------- AE accounts ----------
export async function getAeByOwnerEmail(email) {
  const { rows } = await query('SELECT * FROM ae_accounts WHERE avoma_owner_email = $1', [String(email).toLowerCase()]);
  return rows[0] || null;
}

export async function getAeById(id) {
  const { rows } = await query('SELECT * FROM ae_accounts WHERE id = $1', [id]);
  return rows[0] || null;
}

export async function upsertAeAccount({ email, displayName, firstName, title, slackUserId, outlookUpn, outlookConnected }) {
  const { rows } = await query(
    `INSERT INTO ae_accounts (avoma_owner_email, display_name, first_name, title, slack_user_id, outlook_upn, outlook_connected)
     VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,false))
     ON CONFLICT (avoma_owner_email) DO UPDATE SET
       display_name      = COALESCE(EXCLUDED.display_name, ae_accounts.display_name),
       first_name        = COALESCE(EXCLUDED.first_name, ae_accounts.first_name),
       title             = COALESCE(EXCLUDED.title, ae_accounts.title),
       slack_user_id     = COALESCE(EXCLUDED.slack_user_id, ae_accounts.slack_user_id),
       outlook_upn       = COALESCE(EXCLUDED.outlook_upn, ae_accounts.outlook_upn),
       outlook_connected = COALESCE(EXCLUDED.outlook_connected, ae_accounts.outlook_connected)
     RETURNING *`,
    [String(email).toLowerCase(), displayName, firstName, title, slackUserId, outlookUpn, outlookConnected],
  );
  return rows[0];
}

// ---------- OAuth tokens ----------
export async function saveRefreshToken({ aeAccountId, refreshTokenEnc, scope, accountUpn, expiresAt }) {
  await query(
    `INSERT INTO oauth_tokens (ae_account_id, provider, refresh_token_enc, scope, account_upn, expires_at, revoked)
     VALUES ($1,'microsoft',$2,$3,$4,$5,false)
     ON CONFLICT (ae_account_id, provider) DO UPDATE SET
       refresh_token_enc = EXCLUDED.refresh_token_enc,
       scope = EXCLUDED.scope,
       account_upn = EXCLUDED.account_upn,
       expires_at = EXCLUDED.expires_at,
       revoked = false`,
    [aeAccountId, refreshTokenEnc, scope, accountUpn, expiresAt],
  );
}

export async function getRefreshToken(aeAccountId) {
  const { rows } = await query(
    `SELECT * FROM oauth_tokens WHERE ae_account_id = $1 AND provider = 'microsoft' AND revoked = false`,
    [aeAccountId],
  );
  return rows[0] || null;
}

export async function markTokenRevoked(aeAccountId) {
  await query(`UPDATE oauth_tokens SET revoked = true WHERE ae_account_id = $1`, [aeAccountId]);
  await query(`UPDATE ae_accounts SET outlook_connected = false WHERE id = $1`, [aeAccountId]);
}

// ---------- Followups ----------
export async function getFollowup(id) {
  const { rows } = await query('SELECT * FROM followups WHERE id = $1', [id]);
  return rows[0] || null;
}

export async function getFollowupByMeeting(meetingUuid) {
  const { rows } = await query('SELECT * FROM followups WHERE meeting_uuid = $1', [meetingUuid]);
  return rows[0] || null;
}

// Insert with dedupe guard. Returns { row, created }.
export async function insertFollowupIfNew(data) {
  const { rows } = await query(
    `INSERT INTO followups (meeting_uuid, status) VALUES ($1, 'processing')
     ON CONFLICT (meeting_uuid) DO NOTHING
     RETURNING *`,
    [data.meeting_uuid],
  );
  if (rows[0]) return { row: rows[0], created: true };
  const existing = await getFollowupByMeeting(data.meeting_uuid);
  return { row: existing, created: false };
}

// Generic partial update by id.
export async function updateFollowup(id, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return getFollowup(id);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const vals = keys.map((k) => patch[k]);
  const { rows } = await query(
    `UPDATE followups SET ${sets} WHERE id = $1 RETURNING *`,
    [id, ...vals],
  );
  return rows[0];
}

export async function setStatus(id, status, { actor = 'system', detail = {} } = {}) {
  const before = await getFollowup(id);
  const row = await updateFollowup(id, { status });
  await audit({ followupId: id, meetingUuid: before?.meeting_uuid, event: `status_${status}`, actor, from: before?.status, to: status, detail });
  return row;
}

// Single-send guarantee: transition to 'sending' only from a reviewable state.
// Returns the row if this call won the race, else null.
export async function claimForSend(id, actor) {
  const { rows } = await query(
    `UPDATE followups SET status = 'sending', action_taken_by = $2, action_taken_at = NOW()
     WHERE id = $1 AND status IN ('awaiting_review','edited','send_failed','needs_attention')
     RETURNING *`,
    [id, actor],
  );
  return rows[0] || null;
}

// Same idea for saving a draft.
export async function claimForDraft(id, actor) {
  const { rows } = await query(
    `UPDATE followups SET status = 'drafting', action_taken_by = $2, action_taken_at = NOW()
     WHERE id = $1 AND status IN ('awaiting_review','edited','send_failed','needs_attention')
     RETURNING *`,
    [id, actor],
  );
  return rows[0] || null;
}

// ---------- Attachments ----------
export async function addAttachment(followupId, a) {
  const { rows } = await query(
    `INSERT INTO attachments (followup_id, file_name, content_type, size_bytes, slack_file_id, storage_ref)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [followupId, a.file_name, a.content_type, a.size_bytes, a.slack_file_id, a.storage_ref],
  );
  return rows[0];
}

export async function listAttachments(followupId) {
  const { rows } = await query('SELECT * FROM attachments WHERE followup_id = $1 ORDER BY created_at', [followupId]);
  return rows;
}
