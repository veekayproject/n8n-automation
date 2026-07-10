# Avoma → OpenAI → Slack → Outlook Follow-Up Platform

A single, self-contained application for automated, human-in-the-loop
post-meeting follow-up. When Avoma finishes processing an external
customer/prospect meeting, the app drafts a personalized follow-up email with
OpenAI, sends it to the meeting owner (AE) in Slack for review/edit, and lets
the AE **send it from their own Outlook inbox** (or save it as an Outlook draft)
with one click. Every step is logged and — when HubSpot is connected — recorded
against the contact, company, and deal.

> **One app, one webhook URL, one database.** No n8n, no external orchestrator.
> You deploy the service, point Avoma's webhook at it, and each AE connects
> their Outlook once.

> **An email is never sent without explicit AE approval.** The app only ever
> drafts. The AE reviews, optionally edits, and chooses to Send or Save to Drafts.

---

## How it works (7 steps, all inside one service)

1. **Avoma webhook** (`POST /webhooks/avoma`) — Avoma calls this directly when
   AI notes are ready. The app pulls full meeting details, notes, summary,
   action items, and participants from Avoma.
2. **Filter + dedupe** — Confirms the meeting is external (a participant outside
   the internal domains), ignores internal meetings, and guarantees a meeting is
   processed only once (Postgres unique key).
3. **Generate email (OpenAI)** — Builds a strict, grounded prompt from the
   meeting data + the correct Vieu template (pricing-discussed vs. not) and
   generates subject + body. First call → new email; 2nd/3rd+ call → reply in
   the existing Outlook thread.
4. **Slack review DM** — Posts an interactive Block Kit message as a **DM to the
   AE** with prospect/company/meeting details, suggested subject + body,
   recipient + CC, Avoma link, and CRM link.
5. **Edit in Slack** — "Edit" opens a modal where the AE can change subject,
   body, To / CC / BCC and upload file attachments.
6. **Send via Outlook** — The AE clicks **Send now** or **Save to Drafts**. The
   email is sent/drafted from the AE's *own* Outlook mailbox via per-AE delegated
   OAuth (appears in their Sent / Drafts folder). The VP GTM is always in CC.
7. **Status, audit log & CRM** — The Slack message updates with the final status
   (Draft created → Waiting → Edited → Sent / Failed / Cancelled). Everything is
   written to the audit log, and the sent email is logged in HubSpot against the
   contact, company, and deal.

See [`docs/architecture.md`](docs/architecture.md) for the full data flow,
state machine, API surface, and error-handling model.

---

## Project structure

```
avoma-followup-workflow/
├── README.md
├── docs/
│   ├── architecture.md           # Data flow, state machine, auth, errors
│   └── setup.md                  # Step-by-step deployment
├── service/                      # The whole application
│   ├── package.json
│   ├── Dockerfile
│   └── src/
│       ├── index.js              # Express app + route wiring
│       ├── config.js             # env + config/config.json
│       ├── db.js                 # Postgres pool + migration runner
│       ├── routes/
│       │   ├── avomaWebhook.js       # POST /webhooks/avoma  (the entry point)
│       │   ├── slackInteractivity.js # POST /slack/interactivity
│       │   └── oauthOutlook.js       # per-AE Outlook OAuth connect
│       ├── services/
│       │   ├── avoma.js          # fetch meeting/notes/participants
│       │   ├── classify.js       # external/internal, primary contact, pricing, sequence
│       │   ├── pipeline.js       # the core engine: fetch→classify→draft→notify
│       │   ├── openai.js         # grounded prompt + template → draft
│       │   ├── slack.js          # review message, edit modal, updates, files
│       │   ├── outlook.js        # Microsoft Graph send / draft / thread reply
│       │   ├── sendEngine.js     # final Send/Save orchestration + status
│       │   ├── hubspot.js        # log email on contact + company + deal
│       │   ├── followups.js      # data access + state machine
│       │   └── audit.js          # append-only audit trail
│       └── lib/                  # logger, retry/backoff, crypto (token enc, sig verify)
├── supabase/
│   └── schema.sql                # Postgres schema (audit, dedupe, tokens, AE map)
├── prompts/
│   ├── system-followup.md        # OpenAI system prompt (strict grounding rules)
│   └── user-followup.md          # User-message template (data injection)
├── templates/
│   ├── pricing_discussed.md      # Vieu template #1
│   └── pricing_not_discussed.md  # Vieu template #2
├── config/
│   └── config.example.json       # Internal domains, always-CC, asset links, etc.
├── docker-compose.yml            # Postgres + the app
└── .env.example                  # All secrets / connection strings
```

---

## Public endpoints (all on the one service)

| Endpoint | Purpose | Where the URL goes |
|---|---|---|
| `POST /webhooks/avoma` | Meeting trigger + full pipeline | Paste into **Avoma** webhook settings |
| `POST /slack/interactivity` | Edit modal, Send / Save / Cancel buttons | **Slack app** Interactivity request URL |
| `GET /oauth/outlook/start` · `/callback` | Per-AE Outlook OAuth connect | Each AE visits `/start` once |
| `POST /webhooks/avoma/reprocess/:uuid` | Manual re-run for a meeting (testing) | internal, secret-protected |
| `GET /health` | Liveness / DB check | monitoring |

---

## Quick start

```bash
cp .env.example .env                       # fill in secrets
cp config/config.example.json config/config.json   # internal domains, VP GTM CC, asset links
docker compose up -d                       # Postgres + app, applies supabase/schema.sql
curl localhost:8080/health                 # {"ok":true}
```

Then:
1. Register the Slack app (Interactivity URL + scopes) and the Azure app (per-AE
   Outlook OAuth) — see [`docs/setup.md`](docs/setup.md).
2. Each AE visits `https://<host>/oauth/outlook/start?ae=<their-email>` once to
   connect their inbox.
3. Paste `https://<host>/webhooks/avoma` into Avoma's webhook settings. Done.

---

## Values you must provide

Placeholders live in `config/config.example.json` and `.env.example`:

- **Internal domains** to exclude — default `["vieu.com"]`
- **Always-CC address** — your **VP GTM** email
- **Static asset links** — one-pager, deck, "Vieu vs Team Link" comparison, case
  study, "Best practices for orchestrating warm intros", security/privacy
- **HubSpot portal ID** — for CRM deep links
- **API keys / secrets** — Avoma, OpenAI, Slack (bot + signing), Azure (Outlook)
  client id/secret, HubSpot token, Postgres URL

---

## Deploying it somewhere simple

It's a plain Node 20 service + Postgres, so it runs anywhere: `docker compose up`
on a VM, or a container host (Render, Railway, Fly, Replit, Azure Container
Apps). The only requirements are a public HTTPS URL (for the Avoma webhook,
Slack interactivity, and the Outlook OAuth callback) and a Postgres database.
