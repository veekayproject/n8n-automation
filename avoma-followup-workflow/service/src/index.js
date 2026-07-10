// Companion service entrypoint.
import express from 'express';
import config from './config.js';
import { log } from './lib/logger.js';
import { runMigrations, pool } from './db.js';
import { avomaRouter } from './routes/avomaWebhook.js';
import { slackRouter } from './routes/slackInteractivity.js';
import { oauthRouter } from './routes/oauthOutlook.js';

const app = express();
app.disable('x-powered-by');

app.get('/health', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Routers mount their own body parsers (raw body needed for signatures).
app.use('/webhooks', avomaRouter);   // <-- paste /webhooks/avoma into Avoma
app.use('/slack', slackRouter);
app.use('/oauth/outlook', oauthRouter);

app.use((req, res) => res.status(404).json({ error: 'not found', path: req.path }));

async function main() {
  if (process.env.RUN_MIGRATIONS !== 'false') {
    try { await runMigrations(); } catch (e) { log.error('migrations failed (continuing)', { err: e.message }); }
  }
  app.listen(config.port, () => log.info('service listening', { port: config.port, publicBaseUrl: config.publicBaseUrl }));
}

main().catch((e) => { log.error('fatal boot error', { err: e.message }); process.exit(1); });
