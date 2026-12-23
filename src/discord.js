import selfbot from 'discord.js-selfbot-v13';
import { setTimeout as delay } from 'node:timers/promises';
import { createAiClient } from './ai.js';
import { readDiscordControl } from './discord-controls.js';

const { Client, Constants } = selfbot;
const { RelationshipTypes, ChannelTypes } = Constants;

const MAX_MESSAGE_LENGTH = 2000;

function isDm(channel) {
  return Boolean(channel) && (channel.type === 'DM' || channel.type === ChannelTypes.DM);
}

function chunkMessage(text, limit) {
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

function sameControl(first, second) {
  return first.mode === second.mode && first.historyVersion === second.historyVersion;
}

function previewText(text) {
  const characters = Array.from(text);
  return characters.length > 120 ? `${characters.slice(0, 119).join('')}…` : text;
}

export function startDiscordCore(config, logger, notifier = null) {
  const dc = config.discord;
  const notify = (event, payload) => notifier?.notify?.(event, payload);
  const ai = dc.respondToDms ? createAiClient(dc.ai) : null;
  const client = new Client();

  const histories = new Map();
  const userQueues = new Map();
  const batches = new Map();
  const shutdown = new AbortController();
  const readControl = (userId) => readDiscordControl(dc.controlDirectory, userId);
  const dmContent = config.webhook?.dmContent ?? 'full';
  const minReplyDelay = dc.replyDelayMinMs ?? 0;
  const maxReplyDelay = dc.replyDelayMaxMs ?? minReplyDelay;

  client.on('error', (err) => {
    logger.error('discord', `client error: ${err.message}`);
  });

  async function sendGreeting(userId) {
    const greeting = (dc.friendGreeting ?? '').trim();
    if (!greeting) return;
    try {
      const user = client.users.cache.get(userId) ?? (await client.users.fetch(userId));
      if (!user) return;
      await user.send(greeting);
      logger.info('discord', `sent greeting to ${user.username}`);
    } catch (err) {
      logger.warn('discord', `could not send greeting to ${userId}: ${err.message}`);
    }
  }

  async function acceptRequest(userId) {
    const type = client.relationships.cache.get(userId);
    if (type !== RelationshipTypes.PENDING_INCOMING) return false;
    try {
      await client.api.users['@me'].relationships[userId].put({
        data: { confirm_stranger_request: true },
        DiscordContext: { location: 'Friends' },
      });
      const user = client.users.cache.get(userId);
      const name = user?.username ?? userId;
      logger.info('discord', `accepted friend request from ${name}`);
      notify('discordFriendAccepted', {
        title: 'Discord friend request accepted',
        description: `Accepted **${name}**`,
        color: 'success',
      });
      await sendGreeting(userId);
      return true;
    } catch (err) {
      logger.error('discord', `failed to accept friend request from ${userId}: ${err.message}`);
      notify('errors', {
        title: 'Discord friend request failed',
        description: `Could not accept request from \`${userId}\`: ${err.message}`,
        color: 'error',
      });
      return false;
    }
  }

  async function acceptPendingRequests() {
    const pending = [...client.relationships.cache.entries()]
      .filter(([, type]) => type === RelationshipTypes.PENDING_INCOMING)
      .map(([id]) => id);
    for (const userId of pending) {
      await acceptRequest(userId);
    }
  }

  client.on('relationshipAdd', (userId) => {
    if (!dc.acceptFriendRequests) return;
    const type = client.relationships.cache.get(userId);
    if (type === RelationshipTypes.PENDING_INCOMING) {
      acceptRequest(userId);
    }
  });

  async function handleMessage({ author: user, channel }, inputs) {
    if (shutdown.signal.aborted) return;
    const control = await readControl(user.id);
    const saved = histories.get(user.id);
    const history = saved?.version === control.historyVersion ? saved.messages : [];
    if (saved && saved.messages !== history) histories.delete(user.id);

    const received = await Promise.all(inputs.map((input) => input.control));
    if (control.paused) return;
    const messages = inputs.filter((_, index) => !received[index].paused && sameControl(received[index], control));
    if (!messages.length) return;
    const content = messages.map((message) => message.content).join('\n');

    async function stillActive() {
      if (shutdown.signal.aborted) return false;
      const current = await readControl(user.id);
      return !shutdown.signal.aborted && sameControl(control, current);
    }

    logger.info('discord', `DM from ${user.username}: ${content.slice(0, 120)}`);

    try {
      await channel.sendTyping();
    } catch {}
    if (!(await stillActive())) return;

    let reply;
    let aiFailed = false;
    try {
      reply = await ai.chat(history, content);
    } catch (err) {
      if (!(await stillActive())) return;
      logger.error('discord', `AI error for ${user.username}: ${err.message}`);
      reply = dc.ai.fallbackReply;
      aiFailed = true;
      notify('errors', {
        title: 'AI reply failed',
        description: dmContent === 'full' ? `${user.username}: ${err.message}` : `AI request failed for ${user.username}.`,
        color: 'error',
      });
    }
    if (!reply || !(await stillActive())) return;

    const chunks = chunkMessage(reply, MAX_MESSAGE_LENGTH);
    const deliveredChunks = [];
    const initialDelay = minReplyDelay + Math.floor(Math.random() * (maxReplyDelay - minReplyDelay + 1));
    if (initialDelay) await delay(initialDelay, undefined, { signal: shutdown.signal });
    for (const [index, chunk] of chunks.entries()) {
      if (index && dc.replyChunkDelayMs > 0) {
        await delay(dc.replyChunkDelayMs, undefined, { signal: shutdown.signal });
      }
      if (!(await stillActive())) break;
      try {
        await channel.send(chunk);
        deliveredChunks.push(chunk);
      } catch (err) {
        logger.error('discord', `failed to send DM to ${user.username}: ${err.message}`);
      }
    }

    const fullyDelivered = deliveredChunks.length === chunks.length;
    const deliveredReply = fullyDelivered ? reply : deliveredChunks.join('\n');
    const limit = Math.floor(dc.ai.historyLimit);
    const current = await readControl(user.id);
    if (!aiFailed && deliveredChunks.length && limit >= 2 && current.historyVersion === control.historyVersion) {
      history.push({ role: 'user', content }, { role: 'assistant', content: deliveredReply });
      while (history.length > limit) history.splice(0, 2);
      histories.set(user.id, { version: control.historyVersion, messages: history });
    }
    if (!deliveredChunks.length && (!sameControl(control, current) || shutdown.signal.aborted)) return;

    const messageText = dmContent === 'preview' ? previewText(content) : content;
    const replyText = dmContent === 'preview' ? previewText(deliveredReply) : deliveredReply;

    notify('discordDm', {
      title: 'Discord DM',
      description: dmContent === 'metadata' ? `**${user.username}**` : `**${user.username}**: ${messageText}`,
      fields: dmContent === 'metadata' ? [
        { name: 'Messages received', value: String(messages.length), inline: true },
        { name: 'Reply parts sent', value: String(deliveredChunks.length), inline: true },
      ] : [{ name: 'Reply', value: replyText || 'No reply delivered.' }],
      color: aiFailed || !fullyDelivered ? 'warning' : 'info',
    });
  }

  function queueBatch(message, inputs) {
    const userId = message.author.id;
    const next = (userQueues.get(userId) ?? Promise.resolve())
      .then(() => handleMessage(message, inputs))
      .catch((err) => {
        if (!shutdown.signal.aborted) {
          logger.error('discord', `could not process DM from ${message.author.username}: ${err?.message ?? err}`);
        }
      })
      .finally(() => {
        if (userQueues.get(userId) === next) userQueues.delete(userId);
      });
    userQueues.set(userId, next);
  }

  client.on('messageCreate', (message) => {
    if (!dc.respondToDms || shutdown.signal.aborted) return;
    if (!message.author || message.author.id === client.user?.id) return;
    if (message.author.bot || !isDm(message.channel)) return;
    const content = (message.content ?? '').trim();
    if (!content) return;

    const userId = message.author.id;
    const control = readControl(userId);
    control.catch(() => {}); // The queued job handles read failures, including while a batch is forming.
    const input = { content, control };
    if (!(dc.dmBatchWindowMs > 0)) {
      queueBatch(message, [input]);
      return;
    }

    const existing = batches.get(userId);
    if (existing) {
      existing.inputs.push(input);
      return;
    }
    const inputs = [input];
    const timer = setTimeout(() => {
      batches.delete(userId);
      queueBatch(message, inputs);
    }, dc.dmBatchWindowMs);
    batches.set(userId, { inputs, timer });
  });

  client.once('ready', () => {
    logger.info('discord', `online: logged in as ${client.user.username} (${client.user.id})`);
    notify('discordOnline', {
      title: 'Discord self-bot online',
      description: `Logged in as **${client.user.username}**`,
      color: 'success',
    });
    if (dc.acceptFriendRequests) {
      acceptPendingRequests().catch((err) =>
        logger.error('discord', `failed to load pending friend requests: ${err.message}`),
      );
    }
  });

  logger.info('discord', 'connecting to Discord');
  client.login(dc.token).catch((err) => {
    logger.error('discord', `login failed: ${err.message}`);
    notify('errors', {
      title: 'Discord login failed',
      description: err.message,
      color: 'error',
    });
  });

  async function stop() {
    shutdown.abort();
    for (const { timer } of batches.values()) clearTimeout(timer);
    batches.clear();
    try {
      await client.destroy();
    } catch {}
  }

  return { client, stop };
}
