// Minimal structured logger.
function line(level, msg, meta) {
  const rec = { level, msg, ...(meta || {}) };
  const out = level === 'error' ? console.error : console.log;
  try { out(JSON.stringify(rec)); } catch { out(`${level} ${msg}`); }
}
export const log = {
  info: (msg, meta) => line('info', msg, meta),
  warn: (msg, meta) => line('warn', msg, meta),
  error: (msg, meta) => line('error', msg, meta),
};
export default log;
