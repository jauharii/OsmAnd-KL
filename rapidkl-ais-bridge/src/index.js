import { RapidKlAisBridge } from './bridge.js';
import { loadConfig, loadDotEnv } from './config.js';
import { createLogger } from './logger.js';

loadDotEnv();
const config = loadConfig(process.env);
const logger = createLogger(config.logLevel);
const bridge = new RapidKlAisBridge(config, { logger });

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Received ${signal}; shutting down`);
  try {
    await bridge.stop();
    process.exit(0);
  } catch (err) {
    logger.error(`Error during shutdown: ${err.message}`);
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

bridge.start().catch((err) => {
  logger.error(`Failed to start RapidKL AIS bridge: ${err.message}`);
  process.exit(1);
});
