import { updateDiscordControl } from './discord-controls.js';

const [action, userId, ...extra] = process.argv.slice(2);
const usage = 'Usage: npm run discord:control -- <pause|resume|clear> <Discord user ID>';

try {
  if (action === '--help' && !userId) {
    console.log(usage);
  } else {
    if (!action || !userId || extra.length) throw new Error(usage);
    const { config } = await import('./config.js');
    await updateDiscordControl(config.discord.controlDirectory, action, userId);
    console.log(`Saved ${action} for Discord user ${userId}`);
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
