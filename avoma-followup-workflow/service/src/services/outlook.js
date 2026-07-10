// Microsoft Graph — per-AE delegated OAuth + send / save-draft / thread lookup.
// Each AE connects their own mailbox once; we store their encrypted refresh
// token and mint access tokens on demand so mail is sent AS the AE.
import config from '../config.js';
import { httpJson, withRetry } from '../lib/retry.js';
import { encrypt, decrypt } from '../lib/crypto.js';
import { getRefreshToken, saveRefreshToken, markTokenRevoked } from './followups.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';

function tokenUrl() {
  return `https://login.microsoftonline.com/${config.ms.tenant}/oauth2/v2.0/token`;
}

export function authorizeUrl(state) {
  const p = new URLSearchParams({
    client_id: config.ms.clientId,
    response_type: 'code',
    redirect_uri: config.ms.redirectUri,
    response_mode: 'query',
    scope: config.ms.scopes,
    state,
  });
  return `https://login.microsoftonline.com/${config.ms.tenant}/oauth2/v2.0/authorize?${p}`;
}

// Exchange an authorization code for tokens (initial connect).
export async function exchangeCode(code) {
  const body = new URLSearchParams({
    client_id: config.ms.clientId,
    client_secret: config.ms.clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.ms.redirectUri,
    scope: config.ms.scopes,
  });
  return httpJson(tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }, { label: 'ms.exchangeCode', attempts: 3 });
}

// Persist a refresh token for an AE (encrypted).
export async function connectAe(aeAccountId, tokenResp) {
  const expiresAt = tokenResp.expires_in ? new Date(Date.now() + tokenResp.expires_in * 1000).toISOString() : null;
  await saveRefreshToken({
    aeAccountId,
    refreshTokenEnc: encrypt(tokenResp.refresh_token),
    scope: tokenResp.scope || config.ms.scopes,
    accountUpn: null,
    expiresAt,
  });
}

// Get a fresh access token for an AE using their stored refresh token.
async function accessTokenForAe(aeAccountId) {
  const rec = await getRefreshToken(aeAccountId);
  if (!rec) { const e = new Error('AE has not connected Outlook'); e.code = 'NOT_CONNECTED'; throw e; }
  const body = new URLSearchParams({
    client_id: config.ms.clientId,
    client_secret: config.ms.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: decrypt(rec.refresh_token_enc),
    scope: config.ms.scopes,
  });
  let resp;
  try {
    resp = await httpJson(tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }, { label: 'ms.refresh', attempts: 3 });
  } catch (err) {
    // invalid_grant → refresh token revoked/expired; force reconnect.
    if (err.status === 400 && /invalid_grant/.test(JSON.stringify(err.body || ''))) {
      await markTokenRevoked(aeAccountId);
      const e = new Error('Outlook connection expired — please reconnect'); e.code = 'RECONNECT'; throw e;
    }
    throw err;
  }
  // Refresh tokens may rotate — persist the new one.
  if (resp.refresh_token) {
    await saveRefreshToken({
      aeAccountId,
      refreshTokenEnc: encrypt(resp.refresh_token),
      scope: resp.scope || config.ms.scopes,
      accountUpn: null,
      expiresAt: resp.expires_in ? new Date(Date.now() + resp.expires_in * 1000).toISOString() : null,
    });
  }
  return resp.access_token;
}

function toRecipients(list) {
  return (list || []).filter(Boolean).map((address) => ({ emailAddress: { address } }));
}

function toGraphAttachments(attachments) {
  // attachments: [{ file_name, content_type, bytes(Buffer) }]
  return (attachments || []).map((a) => ({
    '@odata.type': '#microsoft.graph.fileAttachment',
    name: a.file_name,
    contentType: a.content_type || 'application/octet-stream',
    contentBytes: Buffer.isBuffer(a.bytes) ? a.bytes.toString('base64') : a.bytes,
  }));
}

// Find the most recent conversation with the prospect (for reply-in-thread).
export async function findThreadWithProspect(aeAccountId, prospectEmail) {
  if (!prospectEmail) return null;
  const token = await accessTokenForAe(aeAccountId);
  const q = new URLSearchParams({
    $search: `"participants:${prospectEmail}"`,
    $top: '1',
    $select: 'id,conversationId,subject,receivedDateTime',
  });
  try {
    const res = await httpJson(`${GRAPH}/me/messages?${q}`, {
      headers: { Authorization: `Bearer ${token}`, ConsistencyLevel: 'eventual' },
    }, { label: 'ms.findThread', attempts: 2 });
    const msg = res?.value?.[0];
    return msg ? { conversationId: msg.conversationId, lastMessageId: msg.id, subject: msg.subject } : null;
  } catch {
    return null; // thread lookup is best-effort; fall back to new email
  }
}

function buildMessage({ subject, bodyHtml, to, cc, bcc, attachments }) {
  return {
    subject,
    body: { contentType: 'HTML', content: bodyHtml },
    toRecipients: toRecipients(to),
    ccRecipients: toRecipients(cc),
    bccRecipients: toRecipients(bcc),
    ...(attachments?.length ? { attachments: toGraphAttachments(attachments) } : {}),
  };
}

// SEND now — from the AE's own mailbox. Saves to Sent Items.
export async function sendMail(aeAccountId, msg) {
  const token = await accessTokenForAe(aeAccountId);
  // Create a draft first so we can capture the message id (sendMail returns 202 no body).
  const draft = await httpJson(`${GRAPH}/me/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildMessage(msg)),
  }, { label: 'ms.createForSend' });

  await withRetry(async () => {
    const res = await fetch(`${GRAPH}/me/messages/${draft.id}/send`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok && res.status !== 202) throw Object.assign(new Error(`graph send ${res.status}`), { status: res.status, body: await res.text() });
  }, { label: 'ms.send' });

  return { messageId: draft.id, webLink: draft.webLink };
}

// SAVE DRAFT — create in the AE's Drafts folder, do not send.
export async function saveDraft(aeAccountId, msg) {
  const token = await accessTokenForAe(aeAccountId);
  const draft = await httpJson(`${GRAPH}/me/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildMessage(msg)),
  }, { label: 'ms.saveDraft' });
  return { messageId: draft.id, webLink: draft.webLink };
}

// Reply within an existing thread (used from the 2nd call onward).
export async function replyInThread(aeAccountId, lastMessageId, { bodyHtml, to, cc, bcc, attachments, subject }) {
  const token = await accessTokenForAe(aeAccountId);
  // createReply gives us a draft that inherits the conversation; then patch + send.
  const reply = await httpJson(`${GRAPH}/me/messages/${lastMessageId}/createReply`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  }, { label: 'ms.createReply' });

  await httpJson(`${GRAPH}/me/messages/${reply.id}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subject: subject || reply.subject,
      body: { contentType: 'HTML', content: bodyHtml },
      toRecipients: toRecipients(to),
      ccRecipients: toRecipients(cc),
      bccRecipients: toRecipients(bcc),
    }),
  }, { label: 'ms.patchReply' });

  if (attachments?.length) {
    for (const a of toGraphAttachments(attachments)) {
      await httpJson(`${GRAPH}/me/messages/${reply.id}/attachments`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(a),
      }, { label: 'ms.replyAttach' });
    }
  }
  return { draftId: reply.id, token };
}

export async function sendExistingDraft(aeAccountId, draftId) {
  const token = await accessTokenForAe(aeAccountId);
  const res = await fetch(`${GRAPH}/me/messages/${draftId}/send`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok && res.status !== 202) throw Object.assign(new Error(`graph send ${res.status}`), { status: res.status });
  return { messageId: draftId };
}

// Who is this AE (UPN / email) — used to confirm the right account is connected.
export async function whoAmI(aeAccountId) {
  const token = await accessTokenForAe(aeAccountId);
  return httpJson(`${GRAPH}/me?$select=mail,userPrincipalName,displayName,givenName`, { headers: { Authorization: `Bearer ${token}` } }, { label: 'ms.me' });
}
