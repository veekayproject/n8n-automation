// Central config loader: merges environment variables (secrets) with
// config/config.json (non-secret operational config).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadJsonConfig() {
  // Look for config/config.json at the project root (one level above service/).
  const candidates = [
    join(__dirname, '..', '..', 'config', 'config.json'),
    join(__dirname, '..', 'config', 'config.json'),
    process.env.CONFIG_PATH,
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const raw = readFileSync(p, 'utf8');
      return JSON.parse(raw);
    } catch { /* try next */ }
  }
  console.warn('[config] config.json not found — using defaults. Copy config/config.example.json → config/config.json');
  return {};
}

const json = loadJsonConfig();

function req(name) {
  const v = process.env[name];
  if (!v) console.warn(`[config] missing env ${name}`);
  return v;
}

export const config = {
  port: parseInt(process.env.PORT || '8080', 10),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
  internalSharedSecret: req('INTERNAL_SHARED_SECRET'),
  tokenEncKey: req('TOKEN_ENC_KEY'),

  databaseUrl: req('DATABASE_URL'),

  avoma: {
    apiKey: req('AVOMA_API_KEY'),
    apiBase: process.env.AVOMA_API_BASE || 'https://api.avoma.com/v1',
    webhookSecret: process.env.AVOMA_WEBHOOK_SECRET || '',
  },

  openai: {
    apiKey: req('OPENAI_API_KEY'),
    model: process.env.OPENAI_MODEL || json.openai?.model || 'gpt-4o',
    temperature: json.openai?.temperature ?? 0.4,
    maxOutputTokens: json.openai?.max_output_tokens ?? 900,
  },

  slack: {
    botToken: req('SLACK_BOT_TOKEN'),
    signingSecret: req('SLACK_SIGNING_SECRET'),
    delivery: json.slack?.delivery || 'dm',
    fallbackChannel: json.slack?.fallback_notify_channel || '',
  },

  ms: {
    clientId: req('MS_CLIENT_ID'),
    clientSecret: req('MS_CLIENT_SECRET'),
    tenant: process.env.MS_TENANT || 'common',
    scopes: process.env.MS_OAUTH_SCOPES || 'offline_access Mail.Send Mail.ReadWrite User.Read',
    redirectUri: process.env.MS_REDIRECT_URI || '',
  },

  hubspot: {
    enabled: json.hubspot?.enabled ?? true,
    token: process.env.HUBSPOT_TOKEN || '',
    portalId: process.env.HUBSPOT_PORTAL_ID || json.hubspot?.portal_id || '',
    logScope: json.hubspot?.log_scope || 'contact_company_deal',
  },

  // operational config (from config.json)
  internalDomains: (json.internal_domains || ['vieu.com']).map((d) => d.toLowerCase()),
  alwaysCc: json.always_cc || [],
  treatAsInternalEmails: (json.treat_as_internal_emails || []).map((e) => e.toLowerCase()),
  avomaMeetingBaseUrl: json.avoma_meeting_base_url || 'https://app.avoma.com/meetings/',
  sender: json.sender || { signature_name: '', signature_title: 'Account Executive' },
  staticAssets: json.static_assets || {},
  attachments: json.attachments || { attach_standard_collateral: false, collateral_paths: [] },
  pricing: json.pricing || { detection: 'auto', keywords: [], standard_pricing_block_markdown: '' },
  threading: json.threading || { reply_from_second_call: true },
};

export default config;
