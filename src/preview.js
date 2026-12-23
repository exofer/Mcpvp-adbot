import { createAiClient } from './ai.js';

async function preview(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: npm run preview -- "Sample DM" or pipe a sample DM to stdin');
    return;
  }
  let sample = args.join(' ');
  if (!args.length && !process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) sample += chunk;
  }
  if (!sample.trim()) throw new Error('Provide a sample DM as an argument or via stdin');

  const { config, isUnset } = await import('./config.js');
  const ai = config.discord.ai;
  if (ai.requiresApiKey && isUnset(ai.apiKey)) throw new Error('Set discord.ai.apiKey or the provider API key in your environment');

  const { text, usage } = await createAiClient(ai).chatWithUsage([], sample.trim());
  console.log(text);
  console.error(`Model: ${ai.model}`);
  if (usage) {
    const counts = [
      ['input', usage.prompt_tokens],
      ['output', usage.completion_tokens],
      ['total', usage.total_tokens],
    ].filter(([, count]) => Number.isFinite(count));
    if (counts.length) console.error(`Tokens: ${counts.map(([label, count]) => `${count} ${label}`).join(', ')}`);
  }
}

try {
  await preview(process.argv.slice(2));
} catch (err) {
  console.error(`Preview failed: ${err.message}`);
  process.exitCode = 1;
}
