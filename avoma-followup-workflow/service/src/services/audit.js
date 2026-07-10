// Append-only audit trail.
import { query } from '../db.js';
import { log } from '../lib/logger.js';

export async function audit({ followupId, meetingUuid, event, actor = 'system', from = null, to = null, detail = {} }) {
  try {
    await query(
      `INSERT INTO audit_log (followup_id, meeting_uuid, event, actor, status_from, status_to, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [followupId || null, meetingUuid || null, event, actor, from, to, detail],
    );
  } catch (e) {
    // Auditing must never break the main flow.
    log.error('audit write failed', { event, err: e.message });
  }
}

export default audit;
