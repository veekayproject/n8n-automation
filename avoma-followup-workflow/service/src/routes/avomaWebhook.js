// Avoma webhook — the single entry point for the whole platform.
// Paste https://<host>/webhooks/avoma into Avoma's webhook settings.
// Verifies the signature (if configured), acks fast, and processes async so a
// slow OpenAI/Slack call never causes Avoma to time out or retry-storm.
import express from 'express';
import config from '../config.js';
import { log } from '../lib/logger.js';
import { verifyHmacHex } from '../lib/crypto.js';
import { processMeetingByUuid } from '../services/pipeline.js';

export const avomaRouter = express.Router();

const rawJson = express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); } });

// Which webhook events mean "AI notes / analysis are ready". Adjust to match
// exactly what your Avoma account emits.
const READY_EVENTS = ['notes_ready', 'ai_notes_ready', 'transcript_ready', 'meeting_processed', 'analysis_ready', 'processed', 'completed'];

function extract(body) {
  const meetingUuid = body.meeting_uuid || body.uuid || body.meeting?.uuid || body.data?.meeting_uuid || body.id;
  const event = String(body.event || body.type || body.status || '').toLowerCase();
  const ready = READY_EVENTS.some((k) => event.includes(k)) || body.notes_ready === true || body.ai_notes_ready === true;
  return { meetingUuid, event, ready };
}

avomaRouter.post('/avoma', rawJson, async (req, res) => {
  // 1. Verify signature (skipped automatically if AVOMA_WEBHOOK_SECRET unset).
  const sig = req.get('x-avoma-signature') || req.get('x-hub-signature-256') || req.get('x-signature');
  if (!verifyHmacHex({ secret: config.avoma.webhookSecret, rawBody: req.rawBody, signature: sig })) {
    return res.status(401).json({ error: 'bad signature' });
  }

  const { meetingUuid, event, ready } = extract(req.body || {});
  if (!meetingUuid) return res.status(200).json({ ok: true, ignored: 'no_meeting_uuid' });
  if (!ready) return res.status(200).json({ ok: true, ignored: `event_not_ready:${event}` });

  // 2. Ack immediately, then process in the background.
  res.status(202).json({ ok: true, accepted: meetingUuid });

  processMeetingByUuid(meetingUuid)
    .then((r) => log.info('meeting processed', { meetingUuid, ...r }))
    .catch((e) => log.error('meeting processing failed', { meetingUuid, err: e.message, stack: e.stack }));
});

// Manual re-trigger for testing / reprocessing a specific meeting.
// POST /webhooks/avoma/reprocess/:uuid  (secured by INTERNAL_SHARED_SECRET)
avomaRouter.post('/avoma/reprocess/:uuid', express.json(), async (req, res) => {
  if (req.get('x-internal-secret') !== config.internalSharedSecret) return res.status(401).json({ error: 'unauthorized' });
  try {
    const r = await processMeetingByUuid(req.params.uuid, req.body || {});
    res.json(r);
  } catch (e) {
    log.error('reprocess failed', { err: e.message });
    res.status(500).json({ error: e.message });
  }
});

export default avomaRouter;
