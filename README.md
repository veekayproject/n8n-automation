# Company Intelligence Platform — n8n Automation

Automated company signal collection, processing, deduplication, and alerting using n8n, Explorium APIs, Supabase, OpenAI, and Slack.

---

## What This Builds

A fully automated intelligence system that:

- Pulls signals from Explorium APIs across 6 signal types
- Stores all data in a structured Supabase PostgreSQL database
- Deduplicates signals using SHA-256 hashing — never re-alerts the same event
- Classifies and summarizes every signal using GPT-4o-mini
- Sends rich Slack alerts and pushes data to your Replit frontend
- Runs on a tiered schedule (every 6h, daily, or weekly per company priority)

### Signal Types Covered

| Signal | Sub-Agent | Schedule |
|--------|-----------|----------|
| Leadership changes (new exec, departures) | `leadership-changes` | Every 6h (Tier 1) |
| Funding rounds, IPOs | `funding-financial` | Daily |
| Acquisitions, mergers, partnerships | `partnerships-acquisitions` | Daily |
| Press releases, major news | `press-releases` | Every 6h (Tier 1) |
| SEC filings (10-K, 8-K, proxy) | `filings-10k` | 2x/week |
| LinkedIn posts from senior leadership | `linkedin-leadership` | Twice daily (weekdays) |

---

## Project Structure

```
n8n-automation/
├── README.md                          # This file
├── docs/
│   └── architecture.md                # Full system architecture diagram
├── schemas/                           # JSON Schema definitions
│   ├── company.schema.json
│   ├── signal.schema.json
│   ├── event.schema.json
│   └── alert.schema.json
├── workflows/
│   ├── master/
│   │   └── master-orchestrator.json   # Import into n8n first
│   ├── sub-agents/
│   │   ├── leadership-changes.json
│   │   ├── funding-financial.json
│   │   ├── partnerships-acquisitions.json
│   │   ├── press-releases.json
│   │   ├── filings-10k.json
│   │   └── linkedin-leadership.json
│   └── notifications/
│       ├── alert-dispatcher.json
│       └── avoma-transcript-email.json  # Avoma call transcript → email
├── prompts/
│   ├── system/                        # System prompts for each AI agent
│   │   ├── master-agent.md
│   │   ├── leadership-agent.md
│   │   ├── funding-agent.md
│   │   ├── partnerships-agent.md
│   │   └── linkedin-agent.md
│   └── structured-output/             # Reusable prompt templates
│       ├── classify-event.md
│       ├── summarize-change.md
│       └── rank-importance.md
├── config/
│   ├── rate-limits.json               # Rate limiting, caching, scheduling config
│   └── environment.example.env        # Copy to .env and fill in values
└── supabase/
    └── schema.sql                     # Full database schema — run this first
```

---

## Setup Guide

### Step 1: Set Up Supabase Database

1. Create a new [Supabase](https://supabase.com) project (free tier is sufficient to start)
2. Go to **SQL Editor** in your Supabase dashboard
3. Copy the contents of `supabase/schema.sql` and run it
4. This creates all 7 tables, indexes, triggers, RLS policies, and helper functions
5. Copy your **Project URL** and **service_role key** from Settings → API

### Step 2: Configure Environment Variables

```bash
cp config/environment.example.env .env
# Edit .env with your actual keys
```

Required variables:
```
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJ...
EXPLORIUM_API_KEY=your_key
OPENAI_API_KEY=sk-proj-...
SLACK_BOT_TOKEN=xoxb-...
SLACK_CHANNEL_ID=C0XXXXXXXXX
REPLIT_WEBHOOK_URL=https://your-app.replit.app/api/webhooks/intelligence
N8N_WEBHOOK_BASE_URL=https://your-n8n.com
```

### Step 3: Import Workflows into n8n

Import in this order:

1. `workflows/notifications/alert-dispatcher.json` — import and **activate** first
2. `workflows/sub-agents/leadership-changes.json` — import and activate
3. `workflows/sub-agents/funding-financial.json` — import and activate
4. `workflows/sub-agents/partnerships-acquisitions.json` — import and activate
5. `workflows/sub-agents/press-releases.json` — import and activate
6. `workflows/sub-agents/filings-10k.json` — import and activate
7. `workflows/sub-agents/linkedin-leadership.json` — import and activate
8. `workflows/master/master-orchestrator.json` — import and activate last

**To import:** In n8n, click **Workflows** → **Import from File** → select the JSON file.

### Step 4: Configure n8n Credentials

In n8n Settings → Credentials, create:

| Credential Name | Type | Notes |
|----------------|------|-------|
| `Supabase Company Intelligence` | Supabase | Use service_role key |
| `Explorium API Key` | HTTP Header Auth | Header: `X-API-Key` |
| `OpenAI API Key` | HTTP Header Auth | Header: `Authorization: Bearer sk-...` |
| `Slack OAuth2` | Slack OAuth2 | Add bot scopes: `chat:write`, `channels:read` |

### Step 5: Add Companies to Track

Insert companies into your Supabase `companies` table:

```sql
INSERT INTO companies (name, domain, industry, tracking_tier, explorium_id)
VALUES
  ('Salesforce', 'salesforce.com', 'SaaS', 1, 'exp_12345'),
  ('HubSpot', 'hubspot.com', 'CRM Software', 1, 'exp_67890'),
  ('Acme Corp', 'acme.com', 'Technology', 2, NULL);
```

Or use the Supabase Table Editor UI.

### Step 6: Trigger a Test Run

Test the system with a single company via the webhook:

```bash
curl -X POST https://your-n8n.com/webhook/trigger-intelligence-run \
  -H "Content-Type: application/json" \
  -d '{
    "trigger_type": "manual_test",
    "signal_types": ["leadership_change"],
    "max_companies": 1,
    "force_refresh": true
  }'
```

---

## Replit Frontend Integration

Your Replit app receives event data via webhook whenever a high-importance event is detected.

### Webhook Payload (POST to `REPLIT_WEBHOOK_URL`)

```json
{
  "company_name": "Acme Corporation",
  "company_domain": "acme.com",
  "signal_type": "Leadership Change",
  "event_subtype": "cro_hire",
  "title": "Acme Corporation hires John Doe as new CRO",
  "summary": "Acme Corporation announced...",
  "what_changed": "New CRO appointed...",
  "importance_score": 85,
  "importance_label": "High",
  "confidence_score": 92,
  "source_urls": ["https://..."],
  "event_date": "2026-02-01",
  "timestamp": "2026-02-18T09:05:00Z",
  "entity_name": "John Doe",
  "entity_role": "Chief Revenue Officer",
  "tags": ["c-suite", "cro", "hire"],
  "replit_app_url": "https://your-app.replit.app/company/acme.com"
}
```

### Replit: Reading from Supabase Directly

Your Replit app can also read from Supabase directly using the `anon` key (read-only, safe for frontend):

```javascript
import { createClient } from '@supabase/supabase-js'

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY  // anon key - read only
)

// Get latest events for a company
const { data: events } = await supabase
  .from('events')
  .select('*, companies(name, domain)')
  .eq('companies.domain', 'acme.com')
  .order('created_at', { ascending: false })
  .limit(20)
```

---

## JSON Schemas

All data objects follow strict schemas defined in `schemas/`. Key schemas:

### Company Object
See `schemas/company.schema.json` — tracks domain, industry, tier, Explorium ID.

### Signal Object
See `schemas/signal.schema.json` — raw API response + `signal_hash` for deduplication.

### Event Object
See `schemas/event.schema.json` — processed event with AI summary, importance score, entity info.

### Alert Object
See `schemas/alert.schema.json` — notification payload sent to Slack/Replit/email.

---

## Rate Limiting & Cost Control

See `config/rate-limits.json` for full configuration. Key controls:

| Control | Value | Purpose |
|---------|-------|---------|
| Max companies per run | 50 | Prevent runaway execution |
| Batch size | 5 | Limit concurrent API calls |
| Signal cache TTL | 6–72h by type | Avoid redundant API calls |
| AI model | gpt-4o-mini | ~50x cheaper than gpt-4o |
| Max AI calls per run | 250 | Hard cost cap |
| Retry backoff | 2s → 4s → 8s | Respect 429 rate limits |

### Monthly Cost Estimate (50 companies)
- **OpenAI**: ~$6–15/month
- **Supabase**: $0 (free tier)
- **Explorium**: Per your plan
- **n8n**: Per your plan (n8n Cloud starts free)

---

## Alert Thresholds

| Importance Score | Label | Action |
|-----------------|-------|--------|
| 80–100 | Critical | Alert to primary Slack channel |
| 60–79 | High | Alert to primary Slack channel |
| 40–59 | Medium | Stored in DB, no alert (can query via Replit app) |
| 0–39 | Low | Stored in DB, no alert |

Adjust thresholds in `config/environment.example.env`:
```
ALERT_IMPORTANCE_THRESHOLD=60
CRITICAL_ALERT_THRESHOLD=80
```

---

## Slack Alert Format

Alerts use Slack Block Kit for rich formatting:

```
🔴 Leadership Change — Acme Corporation
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
*Acme Corporation hires John Doe as new CRO*

Acme announced John Doe as CRO, effective Feb 2026.
Doe led 3x ARR growth at XYZ Corp over 4 years.
This signals aggressive enterprise sales expansion.

👤 Signal Type: Leadership Change
🔴 Importance: High (85/100)
👤 Person: John Doe — Chief Revenue Officer
📅 Event Date: 2026-02-01

🔗 Sources: Source 1 | Source 2
[View in App]  ← Links to Replit frontend

acme.com • Feb 18, 2026, 9:05 AM ET
```

---

## AI Prompts

All agent prompts are in `prompts/`. Key prompts:

- `prompts/system/leadership-agent.md` — How to classify and score leadership changes
- `prompts/system/linkedin-agent.md` — How to extract buying signals from LinkedIn posts
- `prompts/structured-output/classify-event.md` — Universal classification prompt
- `prompts/structured-output/summarize-change.md` — Change detection prompt (old vs new state)
- `prompts/structured-output/rank-importance.md` — Multi-event ranking for sales teams

---

## Troubleshooting

### Signals are being created but no alerts firing
- Check that the sub-agent workflow is **active** (not just saved)
- Check `importance_score` — must be >= 60 (or your threshold) to trigger alert
- Check the `alerts` table for `status=failed` rows with error messages

### Duplicate signals appearing
- Verify `signal_hash` is being computed correctly in the Code node
- Check that the Supabase `signals` table has a UNIQUE constraint on `signal_hash`
- Run: `SELECT signal_hash, COUNT(*) FROM signals GROUP BY signal_hash HAVING COUNT(*) > 1`

### Explorium API returning 429
- Check `api_usage` table for call volume
- Increase `cache_ttl_hours` in `config/rate-limits.json`
- Reduce `max_companies_per_orchestration_run`

### OpenAI calls failing
- Verify the `openai-credentials` credential in n8n has a valid key
- Check that `max_tokens` is not too low for the response schema
- Use `gpt-4o-mini` — it's faster and cheaper for classification tasks

---

## Avoma Call Transcript Emails

`workflows/notifications/avoma-transcript-email.json` emails you the full transcript (plus AI notes/action items) whenever Avoma finishes processing a call. It listens for Avoma's `AINOTE` webhook, fetches the transcript and notes from the Avoma API using the meeting UUID, and sends a formatted email via SMTP.

See **[docs/avoma-webhook-setup.md](docs/avoma-webhook-setup.md)** for the full setup guide (Avoma API key, n8n credentials, subscribing the webhook with Avoma).

---

## Extending the System

### Adding a New Signal Type
1. Create a new sub-agent workflow in `workflows/sub-agents/`
2. Add the new `signal_type` to the `signals.signal_type` CHECK constraint in Supabase
3. Add the new `event_type` to the `events.event_type` CHECK constraint
4. Write a system prompt in `prompts/system/`
5. Register the webhook path in the master orchestrator fan-out

### Adding a New Notification Channel
1. Add a new delivery node in `workflows/notifications/alert-dispatcher.json`
2. Add the channel to the `alerts.channel` CHECK constraint
3. Add the credential in n8n Settings → Credentials

### Adding Companies via API
```bash
curl -X POST https://your-project.supabase.co/rest/v1/companies \
  -H "apikey: YOUR_SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer YOUR_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"New Company","domain":"newco.com","tracking_tier":1}'
```
