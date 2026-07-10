# Avoma → OpenAI → Slack → Outlook Follow-Up Workflow

Automated, human-in-the-loop post-meeting follow-up. When Avoma finishes
processing an external customer/prospect meeting, this system drafts a
personalized follow-up email with OpenAI, sends it to the meeting owner (AE)
in Slack for review/edit, and lets the AE **send it from their own Outlook
inbox** (or save it as an Outlook draft) with one click. Every step is logged
and — when HubSpot is connected — recorded against the contact, company, and
deal.

> **An email is never sent without explicit AE approval.** The workflow only
> ever drafts. The AE reviews, optionally edits, and chooses to Send or Save
> to Drafts.

---

## How it works (7 steps)

1. **Avoma webhook trigger** — Avoma fires a webhook when AI notes are ready.
   The n8n workflow receives the meeting ID, pulls full meeting details, notes,
   summary, transcript insights, action items, and participants.
2. **Filter + dedupe** — Confirms the meeting is external (at least one
   participant outside the internal domains), ignores internal meetings, and
   guarantees a given meeting is processed only once (Postgres unique key).
3. **Generate email (OpenAI)** — Builds a strict, grounded prompt from the
   meeting data + the correct Vieu template (pricing-discussed vs. not) and
   generates subject + body. First call → new email; 2nd/3rd+ call → reply in
   the existing Outlook thread.
4. **Slack review DM** — Posts an interactive Block Kit message as a **DM to
   the AE** (the meeting owner) with prospect/company/meeting details, the
   suggested subject + body, recipient + CC, Avoma link, and CRM link.
5. **Edit in Slack** — "Edit" opens a modal where the AE can change subject,
   body, To / CC / BCC and upload file attachments.
6. **Send via Outlook** — The AE clicks **Send now** or **Save to Drafts**.
   The email is sent/drafted from the AE's *own* Outlook mailbox via per-AE
   delegated OAuth (appears in their Sent / Drafts folder). The VP GTM is
   always kept in CC.
7. **Status, audit log & CRM** — The Slack message updates with the final
   status (Draft created → Waiting → Edited → Sent / Failed / Cancelled).
   Everything is written to the audit log, and the sent email is logged in
   HubSpot against the contact, company, and deal.

See [`docs/architecture.md`](docs/architecture.md) for the full data flow,
sequence diagrams, API surface, and error-handling model.

---

## Project structure

```
avoma-followup-workflow/
├── README.md                     # This file
├── docs/
│   ├── architecture.md           # Full architecture, data flow, sequences, APIs
│   └── setup.md                  # Step-by-step deployment guide
├── n8n/
│   └── avoma-followup.workflow.json   # Importable n8n workflow (Steps 1–4)
├── service/                      # Companion service (Steps 4–7)
│   ├── package.json
│   ├── Dockerfile
│   └── src/
│       ├── index.js              # Express app + route wiring
│       ├── config.js             # Loads env + config/config.json
│       ├── db.js                 # Postgres pool + migration runner
│       ├── routes/               # avoma webhook, slack interactivity, oauth
│       ├── services/             # avoma, openai, slack, outlook, hubspot, dedupe
│       └── lib/                  # logger, retry, crypto
├── supabase/
│   └── schema.sql                # Postgres schema (audit, dedupe, tokens, AE map)
├── prompts/
│   ├── system-followup.md        # OpenAI system prompt (strict grounding rules)
│   └── user-followup.md          # User-message template (data injection)
├── templates/
│   ├── pricing_discussed.md      # Vieu template #1 (pricing discussed)
│   └── pricing_not_discussed.md  # Vieu template #2 (pricing not discussed)
├── config/
│   └── config.example.json       # Internal domains, always-CC, asset links, etc.
├── docker-compose.yml            # Postgres + companion service
└── .env.example                  # All secrets / connection strings
```

---

## Two deployment surfaces, one Postgres

| Concern | Handled by | Public URL you expose |
|---|---|---|
| Avoma webhook, data fetch, filter, dedupe, OpenAI draft, first Slack post | **n8n workflow** | `https://<n8n-host>/webhook/avoma-followup` ← paste this into Avoma |
| Slack interactivity (Edit modal, buttons, file upload) | **companion service** | `https://<service-host>/slack/interactivity` ← Slack app Interactivity URL |
| Per-AE Outlook OAuth consent + callback | **companion service** | `https://<service-host>/oauth/outlook/callback` |
| Outlook send/draft, HubSpot logging, status updates, audit | **companion service** | (internal) |

Both read/write the same Postgres database (`supabase/schema.sql`).

---

## Quick start

1. `cp .env.example .env` and fill in secrets (see [`docs/setup.md`](docs/setup.md)).
2. `cp config/config.example.json config/config.json` and set your internal
   domains, always-CC address (VP GTM), and static asset links.
3. `docker compose up -d` — starts Postgres + the companion service and applies
   `supabase/schema.sql`.
4. Import `n8n/avoma-followup.workflow.json` into n8n, set credentials, activate.
5. Register the Slack app (Interactivity URL + scopes) and the Azure app (per-AE
   Outlook OAuth) — details in `docs/setup.md`.
6. Each AE visits `https://<service-host>/oauth/outlook/start` once to connect
   their inbox.
7. Paste the n8n webhook URL into Avoma's webhook settings.

---

## Values you must provide

These are placeholders in `config/config.example.json` and `.env.example`:

- **Internal domains** to exclude — default `["vieu.com"]`
- **Always-CC address** — your **VP GTM** email
- **Static asset links** — one-pager, deck, "Vieu vs Team Link" comparison,
  case study, "Best practices for orchestrating warm intros", security/privacy
- **HubSpot portal ID** — for building CRM deep links
- **Avoma API key**, **OpenAI API key**, **Slack bot/signing secret**,
  **Azure (Outlook) client ID/secret**, **HubSpot token**, **Postgres URL**
