// Per-AE Outlook OAuth: /start redirects the AE to Microsoft consent,
// /callback stores their encrypted refresh token and marks them connected.
import express from 'express';
import crypto from 'node:crypto';
import config from '../config.js';
import { log } from '../lib/logger.js';
import { audit } from '../services/audit.js';
import * as store from '../services/followups.js';
import { authorizeUrl, exchangeCode, connectAe, whoAmI } from '../services/outlook.js';

export const oauthRouter = express.Router();

// In-memory state map (short-lived). For multi-instance deployments, back this
// with the DB or a signed state token instead.
const stateMap = new Map();
function newState(aeEmail) {
  const s = crypto.randomBytes(16).toString('hex');
  stateMap.set(s, { aeEmail, ts: Date.now() });
  // prune
  for (const [k, val] of stateMap) if (Date.now() - val.ts > 10 * 60 * 1000) stateMap.delete(k);
  return s;
}

// GET /oauth/outlook/start?ae=<owner_email>
oauthRouter.get('/start', (req, res) => {
  const aeEmail = (req.query.ae || '').toString().toLowerCase();
  if (!aeEmail) return res.status(400).send('Missing ae email. Use /oauth/outlook/start?ae=you@vieu.com');
  const state = newState(aeEmail);
  res.redirect(authorizeUrl(state));
});

// GET /oauth/outlook/callback?code=...&state=...
oauthRouter.get('/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  if (error) return res.status(400).send(`Microsoft returned an error: ${error} — ${error_description || ''}`);
  const entry = state && stateMap.get(String(state));
  if (!entry) return res.status(400).send('Invalid or expired state. Please restart the connection.');
  stateMap.delete(String(state));

  try {
    const tokenResp = await exchangeCode(String(code));
    // Provision / find the AE account keyed by the meeting-owner email they started with.
    const ae = await store.upsertAeAccount({ email: entry.aeEmail });
    await connectAe(ae.id, tokenResp);

    // Confirm which mailbox connected and store the UPN + names.
    let upn = null, firstName = null, displayName = null;
    try {
      const me = await whoAmI(ae.id);
      upn = me.mail || me.userPrincipalName || null;
      firstName = me.givenName || null;
      displayName = me.displayName || null;
    } catch (e) { log.warn('whoAmI failed post-connect', { err: e.message }); }

    await store.upsertAeAccount({ email: entry.aeEmail, outlookUpn: upn, outlookConnected: true, firstName, displayName });
    await audit({ meetingUuid: null, event: 'outlook_connected', actor: entry.aeEmail, detail: { upn } });

    // Warn if the connected mailbox differs from the meeting-owner email.
    const mismatch = upn && entry.aeEmail && upn.toLowerCase() !== entry.aeEmail.toLowerCase();
    res.status(200).send(`
      <html><body style="font-family:system-ui;max-width:520px;margin:60px auto;text-align:center">
        <h2>✅ Outlook connected</h2>
        <p>${displayName || entry.aeEmail} — you can now send follow-ups from your own inbox.</p>
        ${mismatch ? `<p style="color:#b45309">Note: you signed in as <b>${upn}</b>, which differs from your meeting-owner email <b>${entry.aeEmail}</b>. That's fine as long as this is the inbox you want to send from.</p>` : ''}
        <p>You can close this tab and return to Slack.</p>
      </body></html>`);
  } catch (e) {
    log.error('oauth callback failed', { err: e.message });
    res.status(500).send('Failed to connect Outlook. Please try again or contact your admin.');
  }
});

export default oauthRouter;
