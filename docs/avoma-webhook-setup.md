# Avoma → Email Call Transcripts

Sends you an email with the full call transcript (plus AI notes/action items, if available) every time Avoma finishes generating notes for a call.

Workflow: `workflows/notifications/avoma-transcript-email.json`

## How it works

```
Avoma (AINOTE webhook) → n8n Webhook → verify signature → fetch meeting + transcript + notes
                                                             from the Avoma API → format email → send
```

Avoma's webhook only tells you *that* a meeting's notes/transcript are ready — it does not
carry the transcript text itself. The workflow uses the `meeting_uuid` from the webhook to pull
the transcript and notes from the Avoma API, then emails the result.

## Step 1 — Create an Avoma Scoped API Key

The workflow needs this to fetch the transcript after the webhook fires.

1. In Avoma, go to **Settings → Integrations → API Keys** (see [help.avoma.com/api-integration-for-avoma](https://help.avoma.com/api-integration-for-avoma))
2. Create a **Scoped API Key**. Give it read access to meetings/transcripts/notes for the users whose calls you want transcribed.
3. Avoma gives you a `CLIENT_KEY:CLIENT_SECRET` pair — that whole string is your API key.

## Step 2 — Import and configure the n8n workflow

1. In n8n: **Workflows → Import from File** → select `workflows/notifications/avoma-transcript-email.json`
2. Create credentials:
   - **Avoma API Key** (HTTP Header Auth) — Header Name: `Authorization`, Header Value: `Bearer <CLIENT_KEY:CLIENT_SECRET>`
   - **SMTP Email** — your outgoing mail server (see `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD` in `config/environment.example.env`)
3. Set environment variables (n8n instance settings or `.env`):
   ```
   AVOMA_WEBHOOK_SECRET=<signing secret Avoma gives you, see Step 3>
   ALERT_EMAIL_TO=you@yourcompany.com
   SMTP_USER=alerts@yourcompany.com
   ```
4. **Activate** the workflow, then copy its **Production URL** from the Webhook node (looks like `https://your-n8n.com/webhook/avoma-transcript`). It must be public HTTPS — Avoma will not deliver to `localhost` or an unreachable URL.

## Step 3 — Subscribe the webhook in Avoma

Avoma webhooks aren't a self-serve UI toggle for every plan. If your org has **Settings → Organization Settings → Integrations → Webhooks**, add a webhook there:

- **URL**: the Production URL from Step 2
- **Method**: POST, **Content type**: `application/json`
- **Event**: `AINOTE` (fires once AI notes + the transcript are generated for a meeting/call)

If you don't see a webhooks page in your Settings, email **Avoma support** (or your Avoma CSM) with:
- The endpoint URL from Step 2
- The event you want: `AINOTE`

They'll subscribe it and give you a signing secret — put that in `AVOMA_WEBHOOK_SECRET` (Step 2.3). The workflow uses it to verify the `X-Avoma-Signature` header on each incoming webhook so random POSTs to your URL can't trigger emails.

Reference: [help.avoma.com/set-up-webhooks](https://help.avoma.com/set-up-webhooks)

## Step 4 — Test it

Have a real (or test) call recorded and processed by Avoma, then check:
- n8n **Executions** tab for the workflow run
- Your inbox for "Call Transcript: ..." — should arrive a few minutes after the call, once Avoma finishes processing

If nothing arrives, check the execution log for the failing node — the most common issues are:
- `Filter Valid Events` routes to nothing → the webhook fired for an event other than `AINOTE`, or the meeting had no `uuid` in the payload (log the raw payload in `Extract Payload` to check the shape Avoma actually sent you)
- `Get Meeting Transcript` / `Get Meeting Notes` 401/403 → API key scope doesn't cover that meeting/user
- No email → check `SMTP Email` credential and that `ALERT_EMAIL_TO` is set

## Notes on reliability

- Avoma retries a webhook delivery up to 5 times over 24 hours if it doesn't get a `200`, and will **unsubscribe your webhook entirely** after repeated failures. The workflow responds `200` immediately (before fetching the transcript or sending email) via the **Acknowledge Immediately** node, so a slow transcript fetch or a bad SMTP config can never cause Avoma to retry or drop the subscription.
- The Avoma API's exact JSON field names can vary slightly by account/API version. `Format Transcript Email` defensively checks a few common shapes (`results`, `transcript`, plain array) — if your account returns something different, check the `Get Meeting Transcript` node's output in an execution and adjust the field names in that Code node.
