# LinkedIn Post Automation

Schedule LinkedIn **company page** posts from a Google Sheet, publish them via n8n,
and — the moment a post goes live — fire a **"post is live, please engage"** alert to
**Slack** and **Microsoft Teams**.

This workflow uses **Option A**: n8n owns both the scheduling and the publishing, so the
LinkedIn API's returned post URN is a free, reliable "it's live" signal (LinkedIn has no
native scheduling and no publish webhook).

```
Schedule (5 min) / manual webhook
   -> Read "Posts" Google Sheet
   -> Find earliest DUE post (status pending AND scheduled_time <= now)
   -> Build LinkedIn Posts API body (author = company org URN)
   -> POST /rest/posts   <-- publishes to the company page
   -> Extract post URN from x-restli-id header  <-- this == "it is live"
   -> fan out:
        - Update sheet row: status=posted, post_urn, post_url
        - Notify Slack (Block Kit)  +  Notify Teams (Power Automate webhook)
```

---

## Prerequisites (the slow one first)

### 1. LinkedIn API access — start this TODAY, it's the long pole

You do **not** need Microsoft admin for this. You need to be an admin of the **LinkedIn Page**.

1. **Be a Page admin.** Ask a current Page super admin to give you at least the
   **Content Admin** role on the company Page. (This is a LinkedIn Page setting under
   *Admin tools -> Manage admins* — nothing to do with the Microsoft 365 admin panel.)
2. **Create a LinkedIn Developer app** at https://www.linkedin.com/developers/apps and
   associate it with the company Page.
3. **Request the Community Management API** product for the app. This is the access that
   grants the `w_organization_social` (write) and `r_organization_social` (read) scopes.
   LinkedIn reviews the request — this can take days to a couple of weeks, so submit early.
4. Grab your **Organization ID** (the number in `urn:li:organization:<ORG_ID>`) — it's in
   the Page URL when you view it as admin, or via the API.

> **If approval stalls:** a third-party tool (Buffer / Hootsuite / Publer) already holds
> approved LinkedIn access and can post to your Page now. Point its "post published" webhook
> (or a Zapier/Make step) at this workflow's `run-linkedin-scheduler` webhook and skip the
> `Publish to Company Page` node. See "Fallback" at the bottom.

### 2. Slack (already configured in this repo)

Reuses the existing **Slack OAuth2** credential from `notifications/alert-dispatcher.json`.
The Slack app needs `chat:write` and access to the target channel. Set `SLACK_CHANNEL_ID`
(or edit the default `#marketing` in the `Notify Slack` node).

### 3. Microsoft Teams — no tenant admin required

The old "Incoming Webhook" connector is being retired by Microsoft. Use **Workflows
(Power Automate)** instead — any channel owner can create this:

1. In Teams, go to the target channel -> **... -> Workflows**.
2. Pick the template **"Post to a channel when a webhook request is received"**.
3. Finish the wizard; it gives you an **HTTP POST URL**. Put it in the `TEAMS_WEBHOOK_URL`
   env var.
4. (Optional) Edit the flow's card to map the JSON fields this workflow sends:
   `title`, `preview`, `callToAction`, `postUrl`, `postUrn`, `publishedAt`.

> If your org has disabled the Workflows app tenant-wide, this is the *only* piece that
> needs IT — ask them to allow Power Automate for your channel. Slack still works regardless.

---

## Google Sheet format

Create a tab named **`Posts`** with this header row (row 1):

| Column | Filled by | Notes |
|---|---|---|
| `row_id` | you | Unique id per row (used to match on update). e.g. `2026-07-16-01` |
| `status` | you / workflow | Leave empty or `scheduled`. Workflow sets it to `posted`. |
| `scheduled_time` | you | `2026-07-20T09:00:00Z` or `2026-07-20 09:00` (UTC if no timezone). |
| `commentary` | you | The post text (hashtags/emoji OK). Required. |
| `media_url` | you | Optional image URL (see "Media posts" below). |
| `media_title` | you | Optional. |
| `post_urn` | workflow | Written back after publishing. |
| `post_url` | workflow | Public URL, written back after publishing. |

The workflow publishes the **earliest due** post per run (status pending **and**
`scheduled_time <= now`). Running every 5 minutes means worst-case ~5 min publish lag —
tighten the schedule interval if you need finer timing.

---

## Environment variables

| Var | Purpose |
|---|---|
| `LINKEDIN_ORG_ID` | Numeric organization id for `urn:li:organization:<id>` |
| `TEAMS_WEBHOOK_URL` | Power Automate Workflows webhook URL |
| `SLACK_CHANNEL_ID` | Target Slack channel id or `#name` |

Credentials configured in n8n:
- **LinkedIn Company Page OAuth2** (`linkedInOAuth2Api`) — client id/secret from the
  Developer app, scopes `w_organization_social r_organization_social`.
- **Google Sheets OAuth2**, **Slack OAuth2** — already present in this repo.

---

## Import & test

1. Import `linkedin-post-scheduler.json` into n8n.
2. Set the `documentId` in both Google Sheets nodes to your spreadsheet id.
3. Attach credentials, set the env vars.
4. Add a test row with `scheduled_time` a minute in the past and a throwaway `commentary`.
5. Trigger the `run-linkedin-scheduler` webhook manually (or wait for the schedule).
6. Confirm: the post appears on the Page, the sheet row flips to `posted` with a
   `post_url`, and both Slack + Teams get the alert.

---

## Media posts (images/video)

The base flow publishes **text-only** posts. LinkedIn image posts need an extra step:
`POST /rest/images?action=initializeUpload` -> `PUT` the bytes to the returned upload URL ->
reference the returned image URN in the post body's `content.media`. Add a
"Register + Upload Image" branch before `Publish to Company Page` when you need this — the
`media_url` column is already reserved for it.

## Fallback (skip LinkedIn API approval)

If you publish via Buffer/Hootsuite/Publer instead:
- Keep everything from `Format Notification` onward.
- Replace the front half with the tool's "post published" webhook hitting
  `run-linkedin-scheduler`, passing at least `commentary` and the live `post_url`.
- Delete the `Publish to Company Page` + `Extract Post URN` nodes (the tool already
  published), and feed the webhook payload straight into `Format Notification`.
