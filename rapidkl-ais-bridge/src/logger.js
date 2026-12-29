const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

function formatMeta(meta) {
  if (meta === undefined) return '';
  if (typeof meta === 'string') return ` ${meta}`;
  if (meta instanceof Error) return ` ${meta.stack || meta.message}`;
  try {
    return ` ${JSON.stringify(meta)}`;
  } catch {
    return ` ${String(meta)}`;
  }
}

export function createLogger(level = 'info') {
  const normalized = String(level || 'info').trim().toLowerCase();
  const threshold = LEVELS[normalized] ?? LEVELS.info;

  const log = (lvl, stream, message, meta) => {
    if (LEVELS[lvl] < threshold) return;
    const line = `${new Date().toISOString()} [${lvl.toUpperCase()}] ${message}${formatMeta(meta)}\n`;
    stream.write(line);
  };

  return Object.freeze({
    level: normalized in LEVELS ? normalized : 'info',
    debug: (message, meta) => log('debug', process.stdout, message, meta),
    info: (message, meta) => log('info', process.stdout, message, meta),
    warn: (message, meta) => log('warn', process.stderr, message, meta),
    error: (message, meta) => log('error', process.stderr, message, meta),
  });
}
