# System Architecture: Company Intelligence Platform

## Overview

This platform automates the collection, processing, deduplication, and alerting of company intelligence signals using n8n workflows, Explorium APIs, and a Supabase PostgreSQL database.

```
┌─────────────────────────────────────────────────────────────────┐
│                     n8n WORKFLOW LAYER                          │
│                                                                  │
│  ┌─────────────────────────────────────────────────────────┐   │
│  │  Master Orchestrator (scheduled every 6h)               │   │
│  │  - Fetches active companies from Supabase               │   │
│  │  - Filters by tier/schedule                             │   │
│  │  - Batches into groups of 5                             │   │
│  │  - Fan-outs to sub-agents in parallel                   │   │
│  └──────────┬──────────────────────────────────────────────┘   │
│             │ (parallel HTTP calls)                             │
│    ┌────────┴──────────────────────────────────────────────┐   │
│    │  Sub-Agents (one workflow per signal type)            │   │
│    │                                                        │   │
│    │  [Leadership] [Funding] [M&A] [Press] [Filings] [LI] │   │
│    │       │           │       │      │       │        │   │   │
│    │       └───────────┴───────┴──────┴───────┴────────┘   │   │
│    │                            │                            │   │
│    └────────────────────────────┼────────────────────────────┘   │
│                                 │                                │
│                    ┌────────────▼───────────┐                   │
│                    │  Alert Dispatcher      │                   │
│                    │  - Slack Block Kit     │                   │
│                    │  - Replit Webhook      │                   │
│                    │  - Email (optional)    │                   │
│                    └────────────────────────┘                   │
└────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                    DATA LAYER (Supabase/PostgreSQL)              │
│                                                                  │
│  companies → signals → events → alerts                          │
│  api_usage    signal_cache   workflow_runs                       │
└─────────────────────────────────────────────────────────────────┘
                              │
                    ┌─────────┴──────────┐
                    │                    │
              ┌─────▼──────┐    ┌───────▼───────┐
              │  Slack     │    │  Replit App   │
              │  Channel   │    │  (Frontend)   │
              └────────────┘    └───────────────┘
```

## Data Flow

### 1. Signal Collection
```
Explorium API → Raw JSON → signal_hash computed → Upsert to signals table
                                                        │
                                              (UNIQUE constraint on signal_hash)
                                              Duplicate = silently skipped
```

### 2. Event Processing
```
New signal → AI Classification (gpt-4o-mini) → events table insert
                                                        │
                                              importance_score >= threshold?
                                                   │           │
                                                 Yes           No
                                                   │           │
                                           Alert Dispatcher  (skip)
```

### 3. Alert Delivery
```
Alert Dispatcher → Build payload → Slack Block Kit message
                              └──→ Replit webhook POST
                              └──→ Log to alerts table
                              └──→ Mark signal is_alerted=true
```

## Deduplication Strategy

Three layers of deduplication:

| Layer | Mechanism | Prevents |
|-------|-----------|---------|
| Signal | `signal_hash` UNIQUE constraint | Same raw event stored twice |
| Event | Events reference `signal_id` | Same event processed twice |
| Alert | `is_alerted` flag on signals | Same alert sent twice |

### How `signal_hash` is computed
```
signal_hash = SHA-256( company_id + "::" + signal_type + "::" + unique_key )

Where unique_key is:
- Leadership: person_id or linkedin_url + title
- Funding: round_id or (date + amount)
- M&A: deal_id or (target_name + announced_date)
- Filing: accession_number
- Press: article_id or URL
- LinkedIn: post_id or URL
```

## Database Schema Overview

```
companies (master list)
    │
    ├── signals (raw API responses, one row per unique event)
    │       └── events (processed, enriched events with AI summaries)
    │               └── alerts (sent notifications)
    │
    ├── signal_cache (TTL cache to avoid duplicate API calls)
    ├── api_usage (cost tracking)
    └── workflow_runs (audit log)
```

## Importance Scoring

All events are scored 0–100 by the AI. This score gates alert delivery:

| Score | Label | Alert? | Examples |
|-------|-------|--------|---------|
| 80–100 | Critical | Yes + critical channel | New CEO, Major acquisition, IPO |
| 60–79 | High | Yes | CRO hire, Series B, Strategic partnership |
| 40–59 | Medium | Optional | VP hire, Minor news |
| 0–39 | Low | No | Director change, Routine press release |

## Scheduling Strategy

| Tier | Description | Frequency | Signal Types |
|------|-------------|-----------|-------------|
| Tier 1 | High-priority accounts | Every 6 hours | All signal types |
| Tier 2 | Active prospects | Daily 6am UTC | Leadership, Funding, M&A, News |
| Tier 3 | Long-tail tracking | Weekly Mon 6am | Leadership, Filings, Funding |

## Cost Estimates

### Monthly (50 companies tracked, Tier 1)
| Item | Volume | Cost Estimate |
|------|--------|--------------|
| Explorium API calls | ~14,400/month | Per your plan |
| OpenAI (gpt-4o-mini) | ~72,000 calls × 600 tokens | ~$6.50/month |
| Supabase (free tier) | Up to 500MB DB, 2GB egress | $0 |
| n8n (cloud) | Unlimited executions | Per your plan |

**Total OpenAI cost: ~$6–15/month** for 50 companies at daily runs.
