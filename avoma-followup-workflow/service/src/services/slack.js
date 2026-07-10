// Slack integration: post the review DM, open the edit modal, update status,
// resolve users by email, download uploaded files.
import { WebClient } from '@slack/web-api';
import config from '../config.js';
import { withRetry } from '../lib/retry.js';

export const slack = new WebClient(config.slack.botToken);

// Resolve an AE's Slack user id from their email (meeting owner email).
export async function lookupSlackUserByEmail(email) {
  try {
    const res = await withRetry(() => slack.users.lookupByEmail({ email }), { label: 'slack.lookupByEmail', attempts: 3 });
    return res.user?.id || null;
  } catch {
    return null;
  }
}

// Open (or reuse) a DM channel with a user.
export async function openDm(userId) {
  const res = await withRetry(() => slack.conversations.open({ users: userId }), { label: 'slack.openDm' });
  return res.channel?.id;
}

function truncate(s, n) { return s && s.length > n ? s.slice(0, n - 1) + '…' : (s || ''); }

// Strip simple HTML to a readable preview for Slack.
function htmlToText(html) {
  return String(html || '')
    .replace(/<\/(p|div|li|ul|ol|br)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<br\s*\/?>(?=)/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Build the interactive review message blocks.
export function reviewBlocks(f, { connected = true } = {}) {
  const statusEmoji = {
    draft_created: '📝', awaiting_review: '🕓', edited: '✏️', needs_attention: '⚠️',
    sending: '📤', sent: '✅', drafting: '📤', draft_saved: '📥', send_failed: '❌',
    draft_failed: '❌', cancelled: '🚫',
  }[f.status] || '📝';

  const to = (f.final_to?.length ? f.final_to : (f.prospect_email ? [f.prospect_email] : [])).join(', ');
  const cc = (f.final_cc || []).join(', ');
  const meetingDate = f.meeting_start ? new Date(f.meeting_start).toISOString().slice(0, 10) : '';

  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: `${statusEmoji} Follow-up draft ready for review` } },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Prospect:*\n${f.prospect_name || '—'}` },
        { type: 'mrkdwn', text: `*Company:*\n${f.prospect_company || '—'}` },
        { type: 'mrkdwn', text: `*Meeting:*\n${truncate(f.meeting_title, 80)}${meetingDate ? `\n${meetingDate}` : ''}` },
        { type: 'mrkdwn', text: `*Status:*\n${f.status}` },
      ],
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*To:*\n${to || '_missing — click Edit_'}` },
        { type: 'mrkdwn', text: `*CC:*\n${cc || '—'}` },
      ],
    },
    { type: 'section', text: { type: 'mrkdwn', text: `*Subject:*\n${f.final_subject || f.draft_subject || '—'}` } },
    { type: 'section', text: { type: 'mrkdwn', text: `*Body:*\n${truncate(htmlToText(f.final_body_html || f.draft_body_html), 2800)}` } },
  ];

  const contextLinks = [];
  if (f.meeting_url) contextLinks.push(`<${f.meeting_url}|Avoma recording>`);
  if (f.crm_record_url) contextLinks.push(`<${f.crm_record_url}|CRM record>`);
  if (contextLinks.length) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: contextLinks.join('  •  ') }] });

  const terminal = ['sent', 'draft_saved', 'cancelled'].includes(f.status);
  if (!terminal) {
    if (!connected) {
      blocks.push({
        type: 'actions',
        elements: [
          { type: 'button', text: { type: 'plain_text', text: 'Connect your Outlook' }, style: 'primary', url: `${config.publicBaseUrl}/oauth/outlook/start?ae=${encodeURIComponent(f.owner_email || '')}`, action_id: 'connect_outlook' },
        ],
      });
    } else {
      blocks.push({
        type: 'actions',
        elements: [
          { type: 'button', text: { type: 'plain_text', text: '✏️ Edit' }, action_id: 'edit_draft', value: f.id },
          { type: 'button', text: { type: 'plain_text', text: '📤 Send now' }, style: 'primary', action_id: 'send_now', value: f.id, confirm: {
            title: { type: 'plain_text', text: 'Send this email?' },
            text: { type: 'mrkdwn', text: 'It will be sent from *your* Outlook inbox.' },
            confirm: { type: 'plain_text', text: 'Send' }, deny: { type: 'plain_text', text: 'Cancel' },
          } },
          { type: 'button', text: { type: 'plain_text', text: '📥 Save to Drafts' }, action_id: 'save_draft', value: f.id },
          { type: 'button', text: { type: 'plain_text', text: '🚫 Cancel' }, style: 'danger', action_id: 'cancel_followup', value: f.id },
        ],
      });
    }
  } else {
    const who = f.action_taken_by ? `<@${f.action_taken_by}>` : 'AE';
    const when = f.sent_at || f.action_taken_at;
    const parts = [`*${f.status === 'sent' ? 'Sent' : f.status === 'draft_saved' ? 'Saved to Drafts' : 'Cancelled'}* by ${who}`];
    if (when) parts.push(new Date(when).toISOString().replace('T', ' ').slice(0, 16) + ' UTC');
    if (f.status === 'sent' && to) parts.push(`to ${to}`);
    if (f.error_detail) parts.push(`\n:warning: ${f.error_detail}`);
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: parts.join('  •  ') }] });
  }
  return blocks;
}

export async function postReview(channel, followup, opts) {
  const res = await withRetry(() => slack.chat.postMessage({
    channel, text: `Follow-up draft for ${followup.prospect_company || 'prospect'}`, blocks: reviewBlocks(followup, opts),
  }), { label: 'slack.postMessage' });
  return { channel: res.channel, ts: res.ts };
}

export async function updateReview(channel, ts, followup, opts) {
  return withRetry(() => slack.chat.update({
    channel, ts, text: `Follow-up draft (${followup.status})`, blocks: reviewBlocks(followup, opts),
  }), { label: 'slack.update' });
}

// Edit modal. private_metadata carries the followup id.
export function editModal(f) {
  return {
    type: 'modal',
    callback_id: 'edit_followup_modal',
    private_metadata: f.id,
    title: { type: 'plain_text', text: 'Edit follow-up' },
    submit: { type: 'plain_text', text: 'Save' },
    close: { type: 'plain_text', text: 'Back' },
    blocks: [
      { type: 'input', block_id: 'subject', label: { type: 'plain_text', text: 'Subject' },
        element: { type: 'plain_text_input', action_id: 'v', initial_value: f.final_subject || f.draft_subject || '' } },
      { type: 'input', block_id: 'body', label: { type: 'plain_text', text: 'Body' },
        element: { type: 'plain_text_input', action_id: 'v', multiline: true, initial_value: (f.final_body_html || f.draft_body_html || '') } },
      { type: 'input', block_id: 'to', label: { type: 'plain_text', text: 'To (comma-separated)' },
        element: { type: 'plain_text_input', action_id: 'v', initial_value: (f.final_to?.length ? f.final_to : (f.prospect_email ? [f.prospect_email] : [])).join(', ') } },
      { type: 'input', block_id: 'cc', optional: true, label: { type: 'plain_text', text: 'CC (comma-separated)' },
        element: { type: 'plain_text_input', action_id: 'v', initial_value: (f.final_cc || []).join(', ') } },
      { type: 'input', block_id: 'bcc', optional: true, label: { type: 'plain_text', text: 'BCC (comma-separated)' },
        element: { type: 'plain_text_input', action_id: 'v', initial_value: (f.final_bcc || []).join(', ') } },
      { type: 'input', block_id: 'files', optional: true, label: { type: 'plain_text', text: 'Attachments' },
        element: { type: 'file_input', action_id: 'v', max_files: 10 } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Tip: the VP GTM is always kept in CC automatically.' }] },
    ],
  };
}

export async function openModal(triggerId, view) {
  return withRetry(() => slack.views.open({ trigger_id: triggerId, view }), { label: 'slack.views.open' });
}

// Download a Slack-hosted file's bytes (for uploaded attachments).
export async function downloadSlackFile(urlPrivate) {
  const res = await fetch(urlPrivate, { headers: { Authorization: `Bearer ${config.slack.botToken}` } });
  if (!res.ok) throw Object.assign(new Error(`slack file download ${res.status}`), { status: res.status });
  return Buffer.from(await res.arrayBuffer());
}

export async function getFileInfo(fileId) {
  const res = await withRetry(() => slack.files.info({ file: fileId }), { label: 'slack.files.info' });
  return res.file;
}
