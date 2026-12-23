import { config } from './config.js';
import { createLogger } from './logger.js';
import { createNotifier } from './notify.js';
import { startMinecraftCore } from './minecraft.js';
import { startDiscordCore } from './discord.js';

const logger = createLogger(config.logging);
const notifier = createNotifier(config.webhook, logger);
const cores = [];

function isUnset(value) {
  if (!value) return true;
  const v = String(value).trim();
  return !v || /^YOUR_/i.test(v) || /^sk-xxx/i.test(v) || v.toLowerCase() === 'changeme';
}

if (config.minecraft.enabled) {
  try {
    cores.push(startMinecraftCore(config, logger, notifier));
  } catch (err) {
    logger.error('main', `minecraft core failed to start: ${err.message}`);
  }
} else {
  logger.info('main', 'minecraft core disabled');
}

if (config.discord.enabled) {
  const { token, ai } = config.discord;
  const needsKey = !ai.baseUrl || /api\.openai\.com|generativelanguage\.googleapis\.com/i.test(ai.baseUrl);
  if (isUnset(token)) {
    logger.warn('main', 'discord core skipped: set discord.token (or DISCORD_TOKEN)');
  } else if (needsKey && isUnset(ai.apiKey)) {
    logger.warn('main', 'discord core skipped: set discord.ai.apiKey (or AI_API_KEY)');
  } else {
    cores.push(startDiscordCore(config, logger, notifier));
  }
} else {
  logger.info('main', 'discord core disabled');
}

if (cores.length === 0) {
  logger.error('main', 'no cores started; check your config');
  process.exit(1);
}

logger.info('main', `started ${cores.length} core${cores.length === 1 ? '' : 's'}`);

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('main', `received ${signal}, shutting down`);
  for (const core of cores) {
    try {
      await core.stop();
    } catch (err) {
      logger.error('main', `stop error: ${err.message}`);
    }
  }
  process.exit(0);
}

process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
process.on('unhandledRejection', (err) => {
  logger.error('main', `unhandled rejection: ${err?.message ?? err}`);
});
