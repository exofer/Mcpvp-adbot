import selfbot from 'discord.js-selfbot-v13';
import { createAiClient } from './ai.js';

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

export function startDiscordCore(config, logger, notifier = null) {
  const dc = config.discord;
  const notify = (event, payload) => notifier?.notify?.(event, payload);
  const ai = dc.respondToDms ? createAiClient(dc.ai) : null;
  const client = new Client();

  const histories = new Map();
  const userQueues = new Map();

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

  async function handleMessage(message) {
    const user = message.author;
    const content = (message.content ?? '').trim();
    if (!content) return;

    logger.info('discord', `DM from ${user.username}: ${content.slice(0, 120)}`);

    const history = histories.get(user.id) ?? [];
    let reply;
    let aiFailed = false;
    try {
      try {
        await message.channel.sendTyping();
      } catch {}
      reply = await ai.chat(history, content);
    } catch (err) {
      logger.error('discord', `AI error for ${user.username}: ${err.message}`);
      reply = dc.ai.fallbackReply;
      aiFailed = true;
      notify('errors', {
        title: 'AI reply failed',
        description: `${user.username}: ${err.message}`,
        color: 'error',
      });
    }
    if (!reply) return;

    const chunks = chunkMessage(reply, MAX_MESSAGE_LENGTH);
    const deliveredChunks = [];
    for (const chunk of chunks) {
      try {
        await message.channel.send(chunk);
        deliveredChunks.push(chunk);
      } catch (err) {
        logger.error('discord', `failed to send DM to ${user.username}: ${err.message}`);
      }
    }

    const fullyDelivered = deliveredChunks.length === chunks.length;
    const deliveredReply = fullyDelivered ? reply : deliveredChunks.join('\n');
    const limit = Math.floor(dc.ai.historyLimit);
    if (!aiFailed && deliveredChunks.length && limit >= 2) {
      history.push({ role: 'user', content }, { role: 'assistant', content: deliveredReply });
      while (history.length > limit) history.splice(0, 2);
      histories.set(user.id, history);
    }

    notify('discordDm', {
      title: 'Discord DM',
      description: `**${user.username}**: ${content}`,
      fields: [{ name: 'Reply', value: deliveredReply || 'No reply delivered.' }],
      color: aiFailed || !fullyDelivered ? 'warning' : 'info',
    });
  }

  client.on('messageCreate', (message) => {
    if (!dc.respondToDms) return;
    if (!message.author || message.author.id === client.user?.id) return;
    if (message.author.bot) return;
    if (!isDm(message.channel)) return;
    if (!(message.content ?? '').trim()) return;

    const userId = message.author.id;
    const next = (userQueues.get(userId) ?? Promise.resolve())
      .then(() => handleMessage(message))
      .catch((err) => {
        logger.error('discord', `could not process DM from ${message.author.username}: ${err?.message ?? err}`);
      })
      .finally(() => {
        if (userQueues.get(userId) === next) userQueues.delete(userId);
      });
    userQueues.set(userId, next);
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
    try {
      await client.destroy();
    } catch {}
  }

  return { client, stop };
}
