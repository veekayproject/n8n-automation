# Architecture

The whole system is **one Node/Express application** plus one Postgres database.
Avoma calls the app's webhook directly; the app does everything else. There is no
external orchestrator (no n8n, no queue service required).

## 1. High-level data flow

```
        +----------------------------------------------+
        |                    AVOMA                      |
        |  Meeting ends -> AI notes processed -> hook   |
        +----------------------+-----------------------+
                               | POST /webhooks/avoma  (meeting_uuid, event)
                               v
+----------------------------------------------------------------------------+
|                     THE APPLICATION (Node/Express)                          |
|                                                                            |
|  routes/avomaWebhook.js   POST /webhooks/avoma                             |
|    - verify signature, ack 202 fast, process async                        |
|         |                                                                  |
|         v  services/pipeline.js  (the engine)                             |
|    1. avoma.js      -> GET meeting + notes + participants (+ prior)        |
|    2. classify.js   -> external? primary contact? pricing? call sequence? |
|                        internal meeting -> STOP                            |
|    3. followups.js  -> INSERT meeting_uuid (UNIQUE) -> duplicate -> STOP   |
|    4. openai.js     -> grounded prompt + Vieu template -> subject + body   |
|    5. hubspot.js    -> resolve contact/company/deal for the CRM link       |
|    6. slack.js      -> open DM with the AE, post interactive review        |
|                                                                            |
|  routes/slackInteractivity.js   POST /slack/interactivity  <- Slack signed |
|    - "Edit"        -> open modal (subject, body, to, cc, bcc, files)       |
|    - modal submit  -> persist edits, stage attachments, update message     |
|    - "Send now"    -> sendEngine -> send via AE's Outlook (Graph)          |
|    - "Save draft"  -> sendEngine -> create Outlook draft in AE's mailbox   |
|    - "Cancel"      -> mark cancelled                                       |
|                                                                            |
|  routes/oauthOutlook.js                                                    |
|    GET /oauth/outlook/start     -> redirect AE to Microsoft consent        |
|    GET /oauth/outlook/callback  -> store per-AE refresh token (encrypted)  |
|                                                                            |
|  sendEngine.js -> Graph send/draft as AE + HubSpot log + status + audit    |
+----------------------------------------+-----------------------------------+
                                         v
                    +--------------------+---------------------+
                    |              POSTGRES / SUPABASE         |
                    |  followups . attachments . ae_accounts . |
                    |  oauth_tokens . audit_log                |
                    +------------------------------------------+
```

## 2. Why one service (and not a low-code orchestrator)

The interactive, stateful, multi-tenant parts of this workflow are exactly what
low-code tools handle poorly, so keeping everything in one app is both simpler
and more robust:

1. **Slack interactivity** — Edit **modals**, **file uploads**, and multi-button
   actions need a signed endpoint that acks within 3s and then does async work.
   That's a first-class Express route.
2. **Per-AE delegated OAuth** — Each AE sends from *their own* mailbox, so we
   store/refresh a **refresh token per AE** and mint access tokens on demand.
3. **State machine + dedupe** — A durable per-meeting status with a single-send
   guarantee is a database concern.

The webhook handler acks Avoma immediately (`202`) and runs the pipeline in the
background (`services/pipeline.js`), so a slow OpenAI or Slack call never causes
Avoma to time out or retry. The same pipeline is callable via
`POST /webhooks/avoma/reprocess/:uuid` for testing/replay.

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
('awaiting_review','edited','send_failed','needs_attention')` — if it affects 0
rows, another click already won the race and the send is skipped.

## 6. Authentication model

| System | Auth | Notes |
|---|---|---|
| Avoma API | API key (`AVOMA_API_KEY`) | Server-to-server, read meeting data |
| Avoma webhook | Shared secret / signature verify (`AVOMA_WEBHOOK_SECRET`) | Reject unsigned calls |
| OpenAI | API key (`OPENAI_API_KEY`) | Model configurable (`OPENAI_MODEL`) |
| Slack | Bot token + signing secret | Verify `X-Slack-Signature` on every request |
| Outlook (per AE) | Azure AD OAuth2 **delegated** | `Mail.Send`, `Mail.ReadWrite`, `offline_access`; refresh token per AE encrypted at rest |
| HubSpot | Private app token | Log engagements; associate contact/company/deal |
| Reprocess endpoint | `INTERNAL_SHARED_SECRET` header | Guards `POST /webhooks/avoma/reprocess/:uuid` |

Refresh tokens are encrypted with `TOKEN_ENC_KEY` (AES-256-GCM) before storage
in `oauth_tokens`. Access tokens are minted on demand and never persisted.

## 7. Error handling & retries

- **Transient API errors** (Avoma/OpenAI/Graph/Slack/HubSpot 429/5xx): retry
  with exponential backoff + jitter (`lib/retry.js`, default 4 attempts).
- **OpenAI content failure / empty**: mark `draft_failed`, still DM the AE so the
  meeting is never silently dropped.
- **Incomplete Avoma notes**: if notes/summary missing, still post the draft but
  flag it (`draft_meta.incomplete_notes`) so the AE reviews carefully.
- **Missing recipient email**: block Send/Save until provided (see §4).
- **Outlook send failure**: status `send_failed`, error surfaced in Slack, retry
  from the message; token-expiry triggers silent refresh, and if the refresh
  token is revoked the AE is prompted to reconnect (`/oauth/outlook/start`).
- **HubSpot logging failure**: non-fatal — email is already sent; logged as
  `hubspot_log_failed` in audit_log.
- **Idempotency**: Avoma may deliver the webhook more than once — the unique
  `meeting_uuid` guard makes reprocessing a no-op. The handler also acks `202`
  before processing so Avoma won't retry on slow work.

## 8. Multi-AE scaling

- No per-meeting configuration. AEs self-onboard once via `/oauth/outlook/start`.
- `ae_accounts` maps `avoma_owner_email → slack_user_id → outlook_upn`. Rows are
  auto-provisioned on first OAuth connect; the Slack user is resolved by email.
- Fallback: if the owner has not connected Outlook, the Slack DM still posts but
  Send/Save are disabled with a "Connect your Outlook" button; optionally a
  `slack.fallback_notify_channel` is notified.

## 9. Reporting / audit

Per your instruction, **no extra reporting metrics** are computed. The
`audit_log` + `followups` tables retain exactly the fields you listed: Avoma
meeting ID, meeting owner, prospect + company, generated draft, final edited
email, approval status, sent timestamp, Outlook message ID, Slack message ref,
and error details.
