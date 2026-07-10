# Architecture

## 1. High-level data flow

```
                         ┌──────────────────────────────────────────────┐
                         │                    AVOMA                      │
                         │  Meeting ends → AI notes processed → webhook  │
                         └───────────────────────┬──────────────────────┘
                                                 │ POST (meeting_uuid, event)
                                                 ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                              n8n WORKFLOW                                     │
│  1. Webhook trigger (/webhook/avoma-followup)                                │
│  2. Verify event = notes/transcript ready                                    │
│  3. GET Avoma meeting + notes + transcript + participants                    │
│  4. Classify external vs internal (internal domains)  ──► internal? STOP     │
│  5. Dedupe: INSERT meeting_uuid into followups (unique) ─► exists? STOP      │
│  6. Determine call sequence (1st vs Nth) via prior meetings with same acct   │
│  7. Pick template (pricing discussed?) + build grounded prompt               │
│  8. OpenAI → { subject, body_html, reasoning }                               │
│  9. Resolve AE (owner email → Slack user + Outlook account) + primary contact│
│ 10. POST draft to companion service  ──►  /internal/draft-created           │
│     (or post Slack Block Kit DM directly, then persist row)                  │
└───────────────────────────────────────────┬────────────────────────────────┘
                                             │ persists row, posts Slack DM
                                             ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                          COMPANION SERVICE (Node/Express)                     │
│                                                                              │
│  POST /slack/interactivity   ← Slack (signed)                                │
│    • "Edit"        → open modal (subject, body, to, cc, bcc, files)          │
│    • modal submit  → persist edits, update Slack message                     │
│    • "Send now"    → send via AE's Outlook (Graph), update status            │
│    • "Save draft"  → create Outlook draft in AE's mailbox                    │
│    • "Cancel"      → mark cancelled                                          │
│                                                                              │
│  GET  /oauth/outlook/start    → redirect AE to Microsoft consent             │
│  GET  /oauth/outlook/callback → store per-AE refresh token (encrypted)       │
│                                                                              │
│  POST /internal/draft-created ← n8n (shared secret) persists + posts Slack   │
│                                                                              │
│  services/outlook.js  → Microsoft Graph sendMail / createDraft as the AE     │
│  services/hubspot.js  → log email engagement on contact + company + deal     │
│  services/slack.js    → post/update Block Kit, open modals, download files   │
│  services/audit.js    → write every state transition to audit_log            │
└───────────────────────────────────────────┬────────────────────────────────┘
                                             ▼
                       ┌─────────────────────┴──────────────────────┐
                       │              POSTGRES / SUPABASE            │
                       │  followups · attachments · ae_accounts ·    │
                       │  oauth_tokens · audit_log                   │
                       └─────────────────────────────────────────────┘
```

## 2. Why n8n + a companion service (not n8n alone)

Three requirements exceed what n8n handles cleanly:

1. **Slack interactivity** — Edit **modals**, **file uploads**, and multi-button
   actions require a signed interactivity endpoint that responds within 3s and
   then does async work. This is a first-class Express route, awkward in n8n.
2. **Per-AE delegated OAuth** — Each AE sends from *their own* mailbox. That
   means storing/refreshing a **refresh token per AE** and minting access
   tokens on demand. n8n credentials are static and admin-scoped, not per-end-user.
3. **State machine + dedupe** — A durable status per meeting with a single-send
   guarantee is a database concern, not a flow concern.

n8n remains the ideal front door for the Avoma webhook, data enrichment, the
OpenAI call, and the first Slack post — so we use it for exactly that.

## 3. Meeting → email decision logic

```
receive webhook
  └─ event is "notes ready" / "transcript ready"?         no → 200 ignore
  └─ fetch meeting, notes, participants
  └─ external participant exists (email domain ∉ internal_domains)?
        no  → 200 ignore (internal meeting)
        yes → continue
  └─ duplicate? (followups has row for meeting_uuid with status ≠ failed)
        yes → 200 ignore
        no  → INSERT followups(meeting_uuid, status='processing')  [UNIQUE guard]
  └─ call sequence for this account:
        count prior external meetings with same customer company (Avoma/HubSpot)
        1st call            → NEW email, template chosen by pricing flag
        2nd/3rd+ call       → REPLY in existing Outlook thread (find via Graph
                              conversation search with the prospect), template
                              still chosen by pricing flag
  └─ pricing discussed?  (heuristic: notes/transcript mention pricing, or an
        Avoma "pricing" topic/keyword; overridable)
        yes → templates/pricing_discussed.md
        no  → templates/pricing_not_discussed.md
  └─ build prompt (system + user) with ONLY grounded data
  └─ OpenAI → subject, body_html
  └─ resolve recipients:
        primary_contact = highest-signal external participant (organizer's
          counterpart / most talk-time), all other externals offered as CC/BCC
          choices in the Slack modal
        cc = [VP GTM] ∪ any config always-CC ∪ AE-selected
  └─ persist draft, post Slack DM
```

## 4. Recipient & CC rules

- **To**: primary external contact (AE confirms/changes in modal).
- **CC (always)**: VP GTM (`config.always_cc`). Internal teammates are otherwise
  excluded, but the VP GTM is intentionally retained.
- **CC (optional)**: other external participants — surfaced in the modal, AE opts in.
- **BCC**: AE-only, entered in the modal.
- Missing primary email → status `needs_attention`, Slack message asks the AE to
  supply the address in the modal before Send/Save is enabled.

## 5. State machine

```
processing ─► draft_created ─► awaiting_review ─┬─► edited ─┐
                                                │           ▼
                                                ├────────► sending ─► sent
                                                │                    └► send_failed ─► (retry) sending
                                                ├────────► drafting ─► draft_saved
                                                └────────► cancelled
```

Every transition writes an `audit_log` row with actor, timestamp, and payload
snapshot. `sent`, `draft_saved`, and `cancelled` are terminal; `send_failed` is
retryable from Slack.

Single-send guarantee: the `Send now` handler performs a conditional update
`UPDATE followups SET status='sending' WHERE id=$1 AND status IN
('awaiting_review','edited','send_failed')` — if it affects 0 rows, another
click already won the race and the send is skipped.

## 6. Authentication model

| System | Auth | Notes |
|---|---|---|
| Avoma API | API key (`AVOMA_API_KEY`) | Server-to-server, read meeting data |
| Avoma webhook | Shared secret / signature verify | Reject unsigned calls |
| OpenAI | API key (`OPENAI_API_KEY`) | Model configurable (`OPENAI_MODEL`) |
| Slack | Bot token + signing secret | Verify `X-Slack-Signature` on every request |
| Outlook (per AE) | Azure AD OAuth2 **delegated** | `Mail.Send`, `Mail.ReadWrite`, `offline_access`; refresh token per AE encrypted at rest |
| HubSpot | Private app token | Log engagements; associate contact/company/deal |
| n8n → service | `INTERNAL_SHARED_SECRET` header | Only n8n may call `/internal/*` |

Refresh tokens are encrypted with `TOKEN_ENC_KEY` (AES-256-GCM) before storage
in `oauth_tokens`. Access tokens are minted on demand and never persisted.

## 7. Error handling & retries

- **Transient API errors** (Avoma/OpenAI/Graph/Slack/HubSpot 429/5xx): retry
  with exponential backoff + jitter (`lib/retry.js`, default 4 attempts).
- **OpenAI content failure / empty**: mark `draft_failed`, DM the AE with a
  "Regenerate" button.
- **Incomplete Avoma notes**: if notes/summary missing, still post the draft but
  flag it in Slack ("⚠️ Avoma notes were incomplete — review carefully").
- **Missing recipient email**: block Send/Save until provided (see §4).
- **Outlook send failure**: status `send_failed`, error surfaced in Slack, retry
  button; token-expiry triggers silent refresh, and if the refresh token is
  revoked the AE is prompted to reconnect (`/oauth/outlook/start`).
- **HubSpot logging failure**: non-fatal — email is already sent; logged as
  `hubspot_log_failed` in audit_log, retried by a periodic sweeper.
- **Idempotency**: Avoma may deliver the webhook more than once — the unique
  `meeting_uuid` guard makes reprocessing a no-op.

## 8. Multi-AE scaling

- No per-meeting configuration. AEs self-onboard once via `/oauth/outlook/start`.
- `ae_accounts` maps `avoma_owner_email → slack_user_id → outlook_upn`. Rows are
  auto-provisioned on first OAuth connect; the Slack user is resolved by email.
- Fallback: if the owner has not connected Outlook, the Slack DM still posts but
  Send/Save are disabled with a "Connect your Outlook" button; optionally a
  `config.fallback_ae` is notified.

## 9. Reporting / audit

Per your instruction, **no extra reporting metrics** are computed. The
`audit_log` + `followups` tables retain exactly the fields you listed: Avoma
meeting ID, meeting owner, prospect + company, generated draft, final edited
email, approval status, sent timestamp, Outlook message ID, Slack message ref,
and error details.
