# Setup & Deployment Guide

This guide gets the whole pipeline running: Postgres, the application, and the
Slack / Azure / HubSpot / Avoma integrations. It's one service — no n8n.

---

## 0. Prerequisites

- Docker + Docker Compose (or Node 20+ and a Postgres you manage)
- A public HTTPS URL for the service (VM, Render/Railway/Fly/Replit, tunnel, …)
- Admin access to: Avoma, a Slack workspace, an Azure AD tenant, HubSpot

---

## 1. Configuration files

```bash
cp .env.example .env
cp config/config.example.json config/config.json
```

Fill in **`config/config.json`** (non-secret):
- `internal_domains` → `["vieu.com"]`
- `always_cc` → your **VP GTM** email (kept in CC on every send)
- `static_assets.*` → real URLs for one-pager, deck, Vieu vs Team Link, case
  study, best-practices, security/privacy
- `hubspot.portal_id` → your HubSpot portal id (for CRM deep links)

Fill in **`.env`** (secrets) — see each integration section below.

Generate the two service secrets:
```bash
# INTERNAL_SHARED_SECRET
openssl rand -hex 32
# TOKEN_ENC_KEY (32 bytes, base64) — encrypts AE refresh tokens
openssl rand -base64 32
```

---

## 2. Database + service

```bash
docker compose up -d          # starts Postgres + service, applies supabase/schema.sql
curl localhost:8080/health    # {"ok":true}
```

The service exposes:
- `POST /internal/draft-created` — called by n8n (secured by `INTERNAL_SHARED_SECRET`)
- `POST /slack/interactivity` — Slack interactivity request URL
- `GET  /oauth/outlook/start` and `/oauth/outlook/callback` — per-AE Outlook OAuth

Put the service behind HTTPS (a reverse proxy / tunnel). `PUBLIC_BASE_URL` must be
the public HTTPS URL — it's used to build the Outlook consent + callback links.

---

## 3. Avoma

1. Create an API token → `AVOMA_API_KEY` in `.env`.
2. Configure an Avoma **webhook** that fires when AI notes / analysis are ready,
   pointing at `https://<service-host>/webhooks/avoma`. If Avoma signs webhooks,
   set `AVOMA_WEBHOOK_SECRET` (the app verifies the signature; if unset,
   verification is skipped).

> The webhook handler (`routes/avomaWebhook.js`) accepts several event names
> (`notes_ready`, `transcript_ready`, `meeting_processed`, …). Adjust the
> `READY_EVENTS` list to the exact event your Avoma account emits.

---

## 4. Slack app

1. Create a Slack app → add **Bot Token Scopes**: `chat:write`, `im:write`,
   `users:read`, `users:read.email`, `files:read`, `files:write`.
2. Install to the workspace → copy the **Bot Token** (`xoxb-…`) → `SLACK_BOT_TOKEN`.
3. Copy the **Signing Secret** → `SLACK_SIGNING_SECRET`.
4. Enable **Interactivity & Shortcuts** → Request URL:
   `https://<service-host>/slack/interactivity`.
5. Make sure each AE's Slack email matches their Avoma meeting-owner email (used
   to resolve the DM). Optionally set `slack.fallback_notify_channel` in config
   for unresolved owners.

---

## 5. Azure AD (per-AE Outlook OAuth)

1. Azure Portal → **App registrations** → New registration.
   - Supported account types: your tenant (or multitenant if AEs span tenants).
   - Redirect URI (Web): `https://<service-host>/oauth/outlook/callback`.
2. **Certificates & secrets** → new client secret → `MS_CLIENT_SECRET`;
   Application (client) ID → `MS_CLIENT_ID`; set `MS_TENANT` (`common` or tenant id).
3. **API permissions** → Microsoft Graph → **Delegated**: `Mail.Send`,
   `Mail.ReadWrite`, `offline_access`, `User.Read`. Grant admin consent if your
   tenant requires it.
4. Each AE connects once: visit
   `https://<service-host>/oauth/outlook/start?ae=<their-avoma-owner-email>`
   and sign in with their Microsoft account. Their encrypted refresh token is
   stored; mail then sends from *their* mailbox and lands in *their* Sent folder.

---

## 6. Point Avoma at the app

That's the whole integration — there is no separate workflow to import. Once the
service is running behind HTTPS:

1. Paste `https://<service-host>/webhooks/avoma` into Avoma's webhook settings
   (step 3).
2. Optional env overrides for classification live in `.env` / `config/config.json`:
   `internal_domains`, `treat_as_internal_emails`, `pricing.keywords`.

To test without a live meeting, replay a payload:

```bash
curl -X POST https://<service-host>/webhooks/avoma \
  -H 'Content-Type: application/json' \
  -d '{"event":"notes_ready","meeting_uuid":"<real-avoma-uuid>"}'
# or force a full reprocess of a specific meeting:
curl -X POST https://<service-host>/webhooks/avoma/reprocess/<uuid> \
  -H "x-internal-secret: $INTERNAL_SHARED_SECRET"
```

---

## 7. HubSpot (optional but enabled by default)

1. Create a **Private App** with scopes: `crm.objects.contacts.read`,
   `crm.objects.companies.read`, `crm.objects.deals.read`,
   `crm.objects.contacts.write` (for engagements). → `HUBSPOT_TOKEN`.
2. Set `HUBSPOT_PORTAL_ID` and `hubspot.enabled: true`.
   On send, the email is logged as an engagement associated with the contact,
   company, and deal. Failures are non-fatal and audited.

---

## 8. End-to-end test

1. Run an external test meeting through Avoma (or replay a webhook payload to
   `/webhooks/avoma` as shown in §6).
2. Confirm: the app returns `202 accepted`, the AE gets a Slack DM with the draft.
3. Click **Edit** → change subject/body/recipients, upload a file → **Save**.
4. Click **Save to Drafts** → verify the draft appears in the AE's Outlook Drafts
   with attachments. Then try **Send now** on another test → verify it lands in
   the prospect's inbox and the AE's Sent folder, VP GTM in CC.
5. Check `followups` + `audit_log` rows, and the HubSpot engagement.

---

## 9. Operational notes

- **Dedupe**: `followups.meeting_uuid` is unique — duplicate Avoma webhooks are
  no-ops.
- **Never auto-sends**: the service only drafts until an AE clicks Send / Save.
- **Missing recipient / incomplete notes**: status becomes `needs_attention`;
  Send/Save is blocked until the AE fills the recipient in the Edit modal.
- **Token expiry**: access tokens refresh silently; a revoked refresh token flips
  the AE to a "Connect your Outlook" button.
- **Scaling AEs**: no per-meeting setup — each new AE just does the one-time
  `/oauth/outlook/start` connect.
