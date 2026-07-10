// Slack interactivity endpoint: Edit button → modal, modal submit → persist edits,
// Send now / Save to Drafts / Cancel buttons → sendEngine / status.
// Slack sends application/x-www-form-urlencoded with a `payload` JSON field.
// We verify the request signature against the RAW body.
import express from 'express';
import config from '../config.js';
import { log } from '../lib/logger.js';
import { verifySlackSignature } from '../lib/crypto.js';
import { audit } from '../services/audit.js';
import * as store from '../services/followups.js';
import { editModal, openModal, updateReview, getFileInfo } from '../services/slack.js';
import * as sendEngine from '../services/sendEngine.js';

export const slackRouter = express.Router();

// Capture the raw body for signature verification.
const rawForm = express.urlencoded({ extended: false, verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); } });

function splitEmails(s) {
  return String(s || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
}

slackRouter.post('/interactivity', rawForm, async (req, res) => {
  const ok = verifySlackSignature({
    signingSecret: config.slack.signingSecret,
    timestamp: req.get('x-slack-request-timestamp'),
    signature: req.get('x-slack-signature'),
    rawBody: req.rawBody,
  });
  if (!ok) return res.status(401).send('bad signature');

  let payload;
  try { payload = JSON.parse(req.body.payload); } catch { return res.status(400).send('bad payload'); }

  // --- Block button actions ---
  if (payload.type === 'block_actions') {
    const action = payload.actions?.[0];
    const followupId = action?.value;
    const userId = payload.user?.id;

    if (action?.action_id === 'edit_draft') {
      const f = await store.getFollowup(followupId);
      if (!f) return res.status(200).send();
      // Must ack within 3s; open modal via trigger_id.
      openModal(payload.trigger_id, editModal(f)).catch((e) => log.error('open modal failed', { err: e.message }));
      return res.status(200).send();
    }

    if (action?.action_id === 'send_now' || action?.action_id === 'save_draft') {
      res.status(200).send(); // ack immediately
      const act = action.action_id === 'send_now' ? 'send' : 'draft';
      sendEngine.execute(followupId, act, userId).catch((e) => log.error('sendEngine failed', { err: e.message }));
      return;
    }

    if (action?.action_id === 'cancel_followup') {
      res.status(200).send();
      const f = await store.getFollowup(followupId);
      const updated = await store.setStatus(followupId, 'cancelled', { actor: userId });
      await store.updateFollowup(followupId, { action_taken_by: userId, action_taken_at: new Date().toISOString() });
      if (f?.slack_channel && f?.slack_message_ts) {
        const fresh = await store.getFollowup(followupId);
        updateReview(f.slack_channel, f.slack_message_ts, fresh, { connected: true }).catch(() => {});
      }
      return;
    }

    return res.status(200).send();
  }

  // --- Modal submit ---
  if (payload.type === 'view_submission' && payload.view?.callback_id === 'edit_followup_modal') {
    const followupId = payload.view.private_metadata;
    const v = payload.view.state.values;
    const get = (block) => v?.[block]?.v?.value ?? '';
    const files = v?.files?.v?.files || []; // file_input returns file objects

    const patch = {
      final_subject: get('subject'),
      final_body_html: get('body'),
      final_to: splitEmails(get('to')),
      final_cc: splitEmails(get('cc')),
      final_bcc: splitEmails(get('bcc')),
      status: 'edited',
    };
    if (!patch.final_to.length) patch.status = 'needs_attention';

    // Respond within 3s.
    res.status(200).json({ response_action: 'clear' });

    try {
      const updated = await store.updateFollowup(followupId, patch);
      await audit({ followupId, meetingUuid: updated.meeting_uuid, event: 'edited', actor: payload.user?.id, to: patch.status, detail: { to: patch.final_to, cc: patch.final_cc, bcc: patch.final_bcc } });

      // Stage uploaded attachments (store the Slack url_private for later download).
      for (const fobj of files) {
        try {
          const info = fobj.url_private ? fobj : await getFileInfo(fobj.id || fobj);
          await store.addAttachment(followupId, {
            file_name: info.name, content_type: info.mimetype, size_bytes: info.size,
            slack_file_id: info.id, storage_ref: info.url_private_download || info.url_private,
          });
        } catch (e) { log.error('attachment stage failed', { err: e.message }); }
      }

      // Refresh the Slack review message.
      if (updated.slack_channel && updated.slack_message_ts) {
        const ae = await store.getAeById(updated.ae_account_id);
        const fresh = await store.getFollowup(followupId);
        updateReview(updated.slack_channel, updated.slack_message_ts, fresh, { connected: ae?.outlook_connected }).catch((e) => log.error('refresh failed', { err: e.message }));
      }
    } catch (e) {
      log.error('modal submit processing failed', { err: e.message });
    }
    return;
  }

  return res.status(200).send();
});

export default slackRouter;
