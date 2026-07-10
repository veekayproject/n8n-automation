// OpenAI draft generation. Loads the system + user prompt files, injects grounded
// meeting data + the chosen template, returns { subject, body_html, ... }.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import config from '../config.js';
import { httpJson } from '../lib/retry.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..', '..'); // project root

function readFirst(paths) {
  for (const p of paths) { try { return readFileSync(p, 'utf8'); } catch { /* next */ } }
  return '';
}

const SYSTEM_PROMPT = readFirst([join(ROOT, 'prompts', 'system-followup.md'), join(__dirname, '..', '..', 'prompts', 'system-followup.md')]);
const USER_TEMPLATE = readFirst([join(ROOT, 'prompts', 'user-followup.md'), join(__dirname, '..', '..', 'prompts', 'user-followup.md')]);

export function loadEmailTemplate(name) {
  return readFirst([join(ROOT, 'templates', `${name}.md`), join(__dirname, '..', '..', 'templates', `${name}.md`)]);
}

function fill(tpl, vars) {
  return tpl.replace(/{{\s*([\w.]+)\s*}}/g, (_, k) => (vars[k] ?? ''));
}

function asList(v) {
  if (!v) return '';
  if (Array.isArray(v)) return v.map((x) => `- ${typeof x === 'string' ? x : (x.text || JSON.stringify(x))}`).join('\n');
  return String(v);
}

// Build the user message from grounded data.
export function buildUserMessage({ meeting, prospect, ae, links, pricingDiscussed, pricingBlock, templateName, callSequence, replyMode }) {
  const templateMarkdown = loadEmailTemplate(templateName);
  return fill(USER_TEMPLATE, {
    call_sequence: callSequence === 1 ? 'first / discovery call' : `${callSequence}th call in existing thread`,
    reply_mode: replyMode,
    pricing_discussed: String(!!pricingDiscussed),
    template_markdown: templateMarkdown,
    prospect_first_name: prospect.firstName || '',
    prospect_full_name: prospect.name || '',
    prospect_title: prospect.title || '',
    prospect_company: prospect.company || '',
    company_context: prospect.companyContext || '',
    ae_first_name: ae.firstName || '',
    ae_title: ae.title || 'Account Executive',
    avoma_meeting_url: links.avomaUrl || '',
    best_practices_warm_intros_url: links.bestPractices || '',
    security_privacy_url: links.security || '',
    pricing_block: pricingDiscussed ? (pricingBlock || '') : '',
    meeting_summary: meeting.summary || '',
    key_points: asList(meeting.keyPoints),
    pain_points: asList(meeting.painPoints),
    questions_raised: asList(meeting.questions),
    next_steps: asList(meeting.nextSteps),
    action_items: asList(meeting.actionItems),
    ae_commitments: asList(meeting.aeCommitments),
  });
}

export async function generateEmail(userMessage) {
  const body = {
    model: config.openai.model,
    temperature: config.openai.temperature,
    max_tokens: config.openai.maxOutputTokens,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userMessage },
    ],
  };
  const res = await httpJson('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.openai.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  }, { label: 'openai.chat', attempts: 3 });

  const content = res?.choices?.[0]?.message?.content || '{}';
  let parsed;
  try { parsed = JSON.parse(content); } catch { parsed = { subject: '', body_html: content, warnings: ['model returned non-JSON'] }; }
  return {
    subject: parsed.subject || '',
    body_html: parsed.body_html || '',
    pricing_included: !!parsed.pricing_included,
    used_points: parsed.used_points || [],
    warnings: parsed.warnings || [],
    model: config.openai.model,
  };
}
