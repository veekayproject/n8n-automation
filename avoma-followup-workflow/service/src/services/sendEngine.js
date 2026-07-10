// Orchestrates the final Send / Save-Draft action: assembles recipients + CC
// (always including VP GTM) + attachments, calls Graph as the AE, updates status,
// logs to HubSpot, and refreshes the Slack message.
import config from '../config.js';
import { log } from '../lib/logger.js';
import { audit } from './audit.js';
import * as store from './followups.js';
import * as outlook from './outlook.js';
import * as hubspot from './hubspot.js';
import { downloadSlackFile, updateReview } from './slack.js';

function uniqLower(arr) {
  return [...new Set((arr || []).filter(Boolean).map((s) => s.trim()).filter(Boolean))];
}

// Merge AE-selected CC with the always-CC (VP GTM), deduped, excluding the To list.
function buildCc(finalCc, toList) {
  const to = new Set(uniqLower(toList).map((s) => s.toLowerCase()));
  return uniqLower([...(finalCc || []), ...config.alwaysCc]).filter((e) => !to.has(e.toLowerCase()));
}

async function materializeAttachments(followupId) {
  const rows = await store.listAttachments(followupId);
  const out = [];
  for (const r of rows) {
    if (!r.storage_ref) continue;
    try {
      const bytes = await downloadSlackFile(r.storage_ref); // storage_ref holds the Slack url_private
      out.push({ file_name: r.file_name, content_type: r.content_type, bytes });
    } catch (e) {
      log.error('attachment fetch failed', { followupId, file: r.file_name, err: e.message });
    }
  }
  return out;
}

async function refreshSlack(followup, opts) {
  if (followup.slack_channel && followup.slack_message_ts) {
    try { await updateReview(followup.slack_channel, followup.slack_message_ts, followup, opts); } catch (e) { log.error('slack refresh failed', { err: e.message }); }
  }
}

// action: 'send' | 'draft'
export async function execute(followupId, action, actorSlackId) {
  // 1. Claim (single-action guarantee).
  const claimed = action === 'send'
    ? await store.claimForSend(followupId, actorSlackId)
    : await store.claimForDraft(followupId, actorSlackId);
  if (!claimed) {
    log.warn('action already taken or not reviewable', { followupId, action });
    return { skipped: true };
  }

  const f = claimed;
  const ae = await store.getAeById(f.ae_account_id);
  if (!ae) {
    await store.updateFollowup(followupId, { status: 'send_failed', error_detail: 'AE account not found' });
    return { error: 'no_ae' };
  }

  const to = uniqLower(f.final_to?.length ? f.final_to : (f.prospect_email ? [f.prospect_email] : []));
  if (!to.length) {
    const updated = await store.updateFollowup(followupId, { status: 'needs_attention', error_detail: 'Recipient email missing' });
    await audit({ followupId, meetingUuid: f.meeting_uuid, event: 'missing_recipient', actor: actorSlackId, to: 'needs_attention' });
    await refreshSlack(updated, { connected: true });
    return { error: 'missing_recipient' };
  }

  const cc = buildCc(f.final_cc, to);
  const bcc = uniqLower(f.final_bcc);
  const subject = f.final_subject || f.draft_subject;
  const bodyHtml = f.final_body_html || f.draft_body_html;
  const attachments = await materializeAttachments(followupId);

  try {
    let result;
    const msg = { subject, bodyHtml, to, cc, bcc, attachments };

    // Resolve the reply target lazily (AE token is available now). For a 2nd+
    // call we reply into the latest Outlook thread with the prospect; if none is
    // found we gracefully fall back to a brand-new email.
    let replyMessageId = f.outlook_thread_id;
    if (f.reply_mode === 'reply_in_thread' && !replyMessageId) {
      const thread = await outlook.findThreadWithProspect(f.ae_account_id, to[0]);
      replyMessageId = thread?.lastMessageId || null;
      if (replyMessageId) await store.updateFollowup(followupId, { outlook_thread_id: replyMessageId });
    }
    const useThread = f.reply_mode === 'reply_in_thread' && replyMessageId;

    if (action === 'send' && useThread) {
      const { draftId } = await outlook.replyInThread(f.ae_account_id, replyMessageId, msg);
      result = await outlook.sendExistingDraft(f.ae_account_id, draftId);
    } else if (action === 'send') {
      result = await outlook.sendMail(f.ae_account_id, msg);
    } else if (action === 'draft' && useThread) {
      const { draftId } = await outlook.replyInThread(f.ae_account_id, replyMessageId, msg);
      result = { messageId: draftId };
    } else {
      result = await outlook.saveDraft(f.ae_account_id, msg);
    }

    const patch = {
      status: action === 'send' ? 'sent' : 'draft_saved',
      final_cc: cc,
      final_to: to,
      final_bcc: bcc,
      final_subject: subject,
      final_body_html: bodyHtml,
      outlook_message_id: result.messageId || null,
      outlook_web_link: result.webLink || null,
      error_detail: null,
      ...(action === 'send' ? { sent_at: new Date().toISOString() } : {}),
    };
    const updated = await store.updateFollowup(followupId, patch);
    await audit({ followupId, meetingUuid: f.meeting_uuid, event: action === 'send' ? 'email_sent' : 'draft_saved', actor: actorSlackId, from: 'sending', to: patch.status, detail: { messageId: result.messageId, to, cc } });
    await refreshSlack(updated, { connected: true });

    // 2. HubSpot logging (only on actual send; non-fatal).
    if (action === 'send' && config.hubspot.enabled && config.hubspot.token) {
      try {
        const ctx = { contactId: f.hubspot_contact_id, companyId: f.hubspot_company_id, dealId: f.hubspot_deal_id };
        if (!ctx.contactId) Object.assign(ctx, await hubspot.resolveCrmContext(to[0]));
        const engagementId = await hubspot.logEmail({
          ...ctx, subject, bodyHtml, toEmail: to[0], timestamp: patch.sent_at, ownerEmail: f.owner_email,
        });
        await store.updateFollowup(followupId, { hubspot_contact_id: ctx.contactId, hubspot_company_id: ctx.companyId, hubspot_deal_id: ctx.dealId });
        await audit({ followupId, meetingUuid: f.meeting_uuid, event: 'hubspot_logged', actor: 'system', detail: { engagementId } });
      } catch (e) {
        await audit({ followupId, meetingUuid: f.meeting_uuid, event: 'hubspot_log_failed', actor: 'system', detail: { err: e.message } });
        log.error('hubspot logging failed', { followupId, err: e.message });
      }
    }

    return { ok: true, status: patch.status };
  } catch (err) {
    const reconnect = err.code === 'RECONNECT' || err.code === 'NOT_CONNECTED';
    const updated = await store.updateFollowup(followupId, { status: 'send_failed', error_detail: err.message });
    await audit({ followupId, meetingUuid: f.meeting_uuid, event: 'send_failed', actor: actorSlackId, from: 'sending', to: 'send_failed', detail: { err: err.message, code: err.code } });
    await refreshSlack(updated, { connected: !reconnect });
    log.error('send/draft failed', { followupId, action, err: err.message });
    return { error: err.message, reconnect };
  }
}
