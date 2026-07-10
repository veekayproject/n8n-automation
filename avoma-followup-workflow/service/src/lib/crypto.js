// AES-256-GCM encryption for refresh tokens at rest, plus Slack signature verify.
import crypto from 'node:crypto';
import config from '../config.js';

function key() {
  // TOKEN_ENC_KEY is base64 of 32 bytes.
  const k = Buffer.from(config.tokenEncKey || '', 'base64');
  if (k.length !== 32) {
    throw new Error('TOKEN_ENC_KEY must be base64 of exactly 32 bytes (AES-256).');
  }
  return k;
}

export function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, enc].map((b) => b.toString('base64')).join(':');
}

export function decrypt(payload) {
  const [ivB64, tagB64, dataB64] = String(payload).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

// Slack request signature verification (v0). rawBody = exact bytes received.
export function verifySlackSignature({ signingSecret, timestamp, signature, rawBody }) {
  if (!timestamp || !signature) return false;
  // Reject requests older than 5 minutes (replay protection).
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (Number.isNaN(age) || age > 60 * 5) return false;
  const base = `v0:${timestamp}:${rawBody}`;
  const hmac = 'v0=' + crypto.createHmac('sha256', signingSecret).update(base).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(signature));
  } catch {
    return false;
  }
}

// Generic HMAC verify for the Avoma webhook (if Avoma signs payloads).
export function verifyHmacHex({ secret, rawBody, signature }) {
  if (!secret) return true; // not configured → skip
  if (!signature) return false;
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = signature.replace(/^sha256=/, '');
  try {
    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(provided));
  } catch {
    return false;
  }
}
