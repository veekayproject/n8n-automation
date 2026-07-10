<!--
USER MESSAGE TEMPLATE — the service/n8n fills {{...}} with grounded data and
sends this as the user turn alongside prompts/system-followup.md.
All {{...}} are string-substituted; omit-or-empty when data is missing.
-->

## Call context
- Call sequence: {{call_sequence}}   (e.g. "first / discovery call" or "3rd call in existing thread")
- Reply mode: {{reply_mode}}         (new_email | reply_in_thread)
- Pricing discussed: {{pricing_discussed}}   (true | false)
- Template to follow (verbatim structure & tone below):

{{template_markdown}}

## Prospect & company
- Prospect first name: {{prospect_first_name}}
- Prospect full name: {{prospect_full_name}}
- Prospect title: {{prospect_title}}
- Company: {{prospect_company}}
- Company context (if any): {{company_context}}

## AE (sender)
- AE first name: {{ae_first_name}}
- AE title: {{ae_title}}

## Static links to use in the template
- Avoma recording URL: {{avoma_meeting_url}}
- Best practices (warm intros) URL: {{best_practices_warm_intros_url}}
- Security & Data Privacy URL: {{security_privacy_url}}

## Pricing block (only if pricing_discussed = true)
{{pricing_block}}

## Grounded meeting data (use ONLY this)
### Summary
{{meeting_summary}}

### Key discussion points
{{key_points}}

### Customer pain points / requirements
{{pain_points}}

### Questions raised on the call
{{questions_raised}}

### Agreed next steps
{{next_steps}}

### Action items
{{action_items}}

### AE follow-up commitments (things the AE promised to do/send)
{{ae_commitments}}

---
Draft the follow-up email now, obeying every rule in the system prompt and
returning the strict JSON object.
