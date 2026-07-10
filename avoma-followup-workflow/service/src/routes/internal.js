// Internal route called by the n8n workflow after it fetches + normalizes the
// Avoma meeting. The SERVICE owns email generation (prompts/templates live here),
// so n8n stays a thin front door. This route: dedupes, generates the draft with
// OpenAI, resolves the AE's Slack DM, and posts the interactive review message.
// Secured by INTERNAL_SHARED_SECRET.
import express from 'express';
import config from '../config.js';
import { log } from '../lib/logger.js';
import { audit } from '../services/audit.js';
import * as store from '../services/followups.js';
import { buildUserMessage, generateEmail } from '../services/openai.js';
import { resolveCrmContext } from '../services/hubspot.js';
import { lookupSlackUserByEmail, openDm, postReview } from '../services/slack.js';

export const internalRouter = express.Router();

internalRouter.use((req, res, next) => {
  if (req.get('x-internal-secret') !== config.internalSharedSecret) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

function firstName(full) { return (full || '').trim().split(/\s+/)[0] || ''; }

// POST /internal/draft-created
// Body: normalized meeting + prospect + ae context produced by n8n (see docs/setup.md §n8n payload).
internalRouter.post('/draft-created', express.json({ limit: '2mb' }), async (req, res) => {
  const b = req.body || {};
  try {
    if (!b.meeting_uuid) return res.status(400).json({ error: 'meeting_uuid required' });

    // 1. Dedupe guard — never process the same meeting twice.
    const { row, created } = await store.insertFollowupIfNew({ meeting_uuid: b.meeting_uuid });
    if (!created && !['processing', 'draft_failed', 'failed'].includes(row.status)) {
      log.info('duplicate meeting ignored', { meeting_uuid: b.meeting_uuid, status: row.status });
      return res.json({ ok: true, deduped: true, followup_id: row.id, status: row.status });
    }

    // 2. Resolve / provision the AE account + Slack id.
    const ae = await store.upsertAeAccount({
      email: b.owner_email,
      displayName: b.owner_name,
      firstName: b.ae_first_name || firstName(b.owner_name),
      title: b.ae_title || config.sender.signature_title,
    });
    let slackUserId = ae.slack_user_id;
    if (!slackUserId && b.owner_email) {
      slackUserId = await lookupSlackUserByEmail(b.owner_email);
      if (slackUserId) await store.upsertAeAccount({ email: b.owner_email, slackUserId });
    }

    // 3. Choose template + pricing block.
    const pricingDiscussed = !!b.pricing_discussed;
    const templateName = pricingDiscussed ? 'pricing_discussed' : 'pricing_not_discussed';
    const pricingBlock = pricingDiscussed ? (b.pricing_block || config.pricing.standard_pricing_block_markdown) : '';

    const links = {
      avomaUrl: b.meeting_url || (config.avomaMeetingBaseUrl + b.meeting_uuid),
      bestPractices: config.staticAssets.best_practices_warm_intros_url || '',
      security: config.staticAssets.security_privacy_url || '',
    };

    // 4. Generate the email with OpenAI (grounded prompt + chosen template).
    let draft;
    try {
      const userMessage = buildUserMessage({
        meeting: b.meeting || {},
        prospect: {
          name: b.prospect_name, firstName: b.prospect_first_name || firstName(b.prospect_name),
          title: b.prospect_title, company: b.prospect_company, companyContext: b.company_context,
        },
        ae: { firstName: ae.first_name || firstName(b.owner_name), title: ae.title },
        links,
        pricingDiscussed,
        pricingBlock,
        templateName,
        callSequence: b.call_sequence || 1,
        replyMode: b.reply_mode || 'new_email',
      });
      draft = await generateEmail(userMessage);
    } catch (e) {
      await store.updateFollowup(row.id, { status: 'draft_failed', error_detail: e.message, owner_email: b.owner_email, ae_account_id: ae.id, prospect_company: b.prospect_company });
      await audit({ followupId: row.id, meetingUuid: b.meeting_uuid, event: 'draft_failed', actor: 'system', to: 'draft_failed', detail: { err: e.message } });
      log.error('openai generation failed', { err: e.message });
      // Still notify the AE so nothing is silently dropped.
      draft = { subject: '(generation failed — please write manually)', body_html: '', warnings: ['OpenAI generation failed: ' + e.message] };
    }

    // 5. Best-effort HubSpot context for the CRM link on the Slack card.
    let crm = {};
    try { crm = await resolveCrmContext(b.prospect_email); } catch (e) { log.warn('crm resolve failed', { err: e.message }); }

    // 6. Persist the draft.
    const hasRecipient = !!b.prospect_email;
    const patch = {
      meeting_title: b.meeting_title,
      meeting_start: b.meeting_start,
      meeting_url: links.avomaUrl,
      ae_account_id: ae.id,
      owner_email: b.owner_email,
      owner_name: b.owner_name,
      prospect_name: b.prospect_name,
      prospect_email: b.prospect_email,
      prospect_company: b.prospect_company,
      external_participants: b.external_participants || [],
      is_external: true,
      call_sequence: b.call_sequence || 1,
      reply_mode: b.reply_mode || 'new_email',
      outlook_thread_id: b.outlook_thread_id || null,
      pricing_discussed: pricingDiscussed,
      template_used: templateName,
      draft_subject: draft.subject,
      draft_body_html: draft.body_html,
      draft_meta: { used_points: draft.used_points, warnings: draft.warnings, model: draft.model, incomplete_notes: !!b.incomplete_notes },
      final_subject: draft.subject,
      final_body_html: draft.body_html,
      final_to: hasRecipient ? [b.prospect_email] : [],
      final_cc: [],
      final_bcc: [],
      hubspot_contact_id: crm.contactId || null,
      hubspot_company_id: crm.companyId || null,
      hubspot_deal_id: crm.dealId || null,
      crm_record_url: crm.recordUrl || null,
      status: hasRecipient ? 'awaiting_review' : 'needs_attention',
      error_detail: draft.body_html ? null : (draft.warnings?.[0] || null),
    };
    let followup = await store.updateFollowup(row.id, patch);
    await audit({ followupId: row.id, meetingUuid: b.meeting_uuid, event: 'draft_created', actor: 'system', from: 'processing', to: patch.status, detail: { warnings: draft.warnings || [] } });

    // 7. Post the Slack review DM (or fall back to a channel).
    let channel = slackUserId ? await openDm(slackUserId) : (config.slack.fallbackChannel || null);
    if (channel) {
      const { ts } = await postReview(channel, followup, { connected: ae.outlook_connected });
      followup = await store.updateFollowup(row.id, { slack_channel: channel, slack_message_ts: ts });
      await audit({ followupId: row.id, meetingUuid: b.meeting_uuid, event: 'slack_posted', actor: 'system', detail: { channel, ts, slackUserId } });
    } else {
      log.warn('no slack destination for AE', { owner: b.owner_email });
    }

    res.json({ ok: true, followup_id: row.id, status: followup.status, slack_ts: followup.slack_message_ts, warnings: draft.warnings });
  } catch (e) {
    log.error('draft-created failed', { err: e.message, stack: e.stack });
    res.status(500).json({ error: e.message });
  }
});

export default internalRouter;
