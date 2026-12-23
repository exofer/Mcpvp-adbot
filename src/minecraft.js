import mineflayer from 'mineflayer';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAdRotation } from './ad-rotation.js';

const DEFAULT_PATTERNS = [
  /^\s*(?:\[[^\]]*\]\s*)*([A-Za-z0-9_]{1,16})\s+whispers(?:\s+to\s+you)?\s*:\s*(.*)$/i,
  /^\s*(?:\[[^\]]*\]\s*)*(?:from|msg from|pm from)\s+([A-Za-z0-9_]{1,16})(?:\s*\([^)]*\))?\s*[:>]\s*(.*)$/i,
  /^\s*(?:\[[^\]]*\]\s*)*([A-Za-z0-9_]{1,16})\s*(?:->|=>|»|➜)\s*(?:me|you)\s*[:»>]?\s*(.*)$/i,
  /^\s*(?:\[[^\]]*\]\s*)*\[([A-Za-z0-9_]{1,16})\s*(?:->|=>|»|➜)\s*(?:me|you)\]\s*[:»>]?\s*(.*)$/i,
  /^\s*\[?(?:msg|pm|private|whisper)\]?\s+([A-Za-z0-9_]{1,16})\s*[:>]\s*(.*)$/i,
  /^\s*(?:\[[^\]]*\]\s*)*([A-Za-z0-9_]{1,16})\s+(?:sent you|messaged you|whispered you)\s*[:>]\s*(.*)$/i,
];

function formatReason(reason) {
  if (typeof reason === 'string') {
    try {
      const parsed = JSON.parse(reason);
      if (typeof parsed === 'string') return parsed;
      if (parsed?.text) return parsed.text;
      if (parsed?.translate) return parsed.translate;
    } catch {}
    return reason;
  }
  if (reason?.text) return reason.text;
  return String(reason ?? 'unknown');
}

function isPlaceholder(value) {
  const text = String(value ?? '').trim();
  return !text || /^YOUR_/i.test(text) || /^<.*>$/.test(text);
}

function stripDashes(id) {
  return String(id ?? '').replace(/-/g, '');
}

function normalizeSession(raw) {
  if (raw === null || raw === undefined) return null;

  let data = raw;
  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return null;
    data = text.startsWith('{') ? JSON.parse(text) : { accessToken: text };
  }
  if (!data || typeof data !== 'object') return null;

  const nested = data.session && typeof data.session === 'object' ? data.session : {};
  const accessToken = data.accessToken ?? data.token ?? data.ssid ?? data.sessionToken ?? nested.accessToken ?? '';
  if (isPlaceholder(accessToken)) return null;

  const profile = data.selectedProfile ?? data.profile ?? data.profileInfo ?? nested.selectedProfile ?? {};
  return {
    accessToken: String(accessToken).trim(),
    ...(data.clientToken ?? nested.clientToken ? { clientToken: data.clientToken ?? nested.clientToken } : {}),
    selectedProfile: {
      id: stripDashes(profile.id ?? data.id ?? data.uuid ?? nested.id ?? ''),
      name: profile.name ?? data.name ?? data.username ?? data.playerName ?? nested.name ?? '',
    },
  };
}

async function resolveSessionProfile(session, mc, logger) {
  if (session.selectedProfile.id && session.selectedProfile.name) return session;

  logger.info('mc', 'resolving session profile from Minecraft API');
  const res = await fetch(mc.sessionProfileUrl, {
    headers: { Authorization: `Bearer ${session.accessToken}` },
    signal: AbortSignal.timeout(mc.sessionProfileTimeoutSeconds * 1000),
  });
  if (!res.ok) throw new Error(`profile lookup failed (HTTP ${res.status})`);

  const profile = await res.json();
  if (!profile?.id || !profile?.name) throw new Error('profile lookup returned no id/name');

  session.selectedProfile = { id: stripDashes(profile.id), name: profile.name };
  return session;
}

function createSessionAuth(session) {
  return (client, options) => {
    client.session = session;
    client.username = session.selectedProfile.name;
    options.username = session.selectedProfile.name;
    options.accessToken = session.accessToken;
    options.haveCredentials = true;
    options.connect(client);
  };
}

export function startMinecraftCore(config, logger, notifier = null) {
  const mc = config.minecraft;
  const ads = createAdRotation(mc, logger);
  const notify = (event, payload) => notifier?.notify?.(event, payload);
  const patterns = [
    ...(mc.useDefaultPrivatePatterns ? DEFAULT_PATTERNS : []),
    ...mc.privateMessagePatterns.map((source) => {
      try {
        return new RegExp(source, 'i');
      } catch (err) {
        throw new Error(`Invalid privateMessagePatterns entry "${source}": ${err.message}`);
      }
    }),
  ];

  const replyCounts = new Map();
  const lastReplyAt = new Map();
  const recent = new Map();

  let bot = null;
  let adTimer = null;
  let adAbort = null;
  let afkTimer = null;
  let reconnectTimer = null;
  let stopped = false;
  let spawned = false;
  let kickedReason = null;
  let sessionPromise = null;
  let sessionErrorLogged = false;

  function sessionConfigured() {
    if (mc.sessionFile) return true;
    if (normalizeSession(mc.session)) return true;
    if (!isPlaceholder(mc.ssid)) return true;
    return false;
  }

  function loadSession() {
    if (sessionPromise) return sessionPromise;

    sessionPromise = (async () => {
      let raw = mc.session;
      if (mc.sessionFile) {
        const file = resolve(mc.sessionFile);
        if (!existsSync(file)) throw new Error(`session file not found: ${file}`);
        raw = JSON.parse(readFileSync(file, 'utf8'));
      } else if (isPlaceholder(raw) && !isPlaceholder(mc.ssid)) {
        raw = mc.ssid;
      }

      const session = normalizeSession(raw);
      if (!session) throw new Error('session is configured but has no accessToken');
      await resolveSessionProfile(session, mc, logger);
      logger.info('mc', `session profile resolved: ${session.selectedProfile.name}`);
      return session;
    })().catch((err) => {
      sessionPromise = null;
      throw err;
    });

    return sessionPromise;
  }

  function parsePrivateMessage(line) {
    if (!line) return null;
    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (match && match[1] && typeof match[2] === 'string') {
        return { sender: match[1], message: match[2].trim() };
      }
    }
    return null;
  }

  function handlePrivate(sender, text) {
    if (!sender || !bot) return;
    const senderKey = sender.toLowerCase();
    if (senderKey === bot.username?.toLowerCase() || senderKey === mc.username?.toLowerCase()) return;

    const message = String(text ?? '').trim();
    if (!message) return;

    const now = Date.now();
    const dedupeWindow = mc.replyDedupeSeconds * 1000;
    for (const [key, at] of recent) {
      if (now - at > dedupeWindow) recent.delete(key);
    }
    const key = `${senderKey}\u0000${message}`;
    if (recent.has(key)) return;
    recent.set(key, now);

    const last = lastReplyAt.get(senderKey) ?? 0;
    if (now - last < mc.replyCooldownSeconds * 1000) return;

    const count = (replyCounts.get(senderKey) ?? 0) + 1;
    replyCounts.set(senderKey, count);

    const reply = count === 1 ? mc.replyFirst : mc.replySecond;
    if (!reply) return;

    lastReplyAt.set(senderKey, now);
    logger.info('mc', `private message from ${sender} (#${count}): ${message}`);
    try {
      bot.chat(`/${mc.whisperCommand} ${sender} ${reply}`);
      logger.info('mc', `replied to ${sender} with the ${count === 1 ? 'first' : 'second'} reply`);
      notify('minecraftPrivateReply', {
        title: 'Minecraft private reply',
        description: `Replied to **${sender}** on \`${mc.host}\``,
        fields: [
          { name: 'Their message', value: message },
          { name: 'Our reply', value: reply },
        ],
        color: 'info',
      });
    } catch (err) {
      logger.error('mc', `failed to reply to ${sender}: ${err.message}`);
    }
  }

  function clearTimers() {
    clearTimeout(adTimer);
    adAbort?.abort();
    clearInterval(afkTimer);
    adTimer = null;
    adAbort = null;
    afkTimer = null;
  }

  async function sendAd(connection, signal) {
    try {
      const message = await ads.nextMessage(undefined, signal);
      if (!message || stopped || bot !== connection) return;
      logger.info('mc', 'sending ad message');
      connection.chat(message);
      notify('minecraftAdSent', {
        title: 'Minecraft ad sent',
        description: `Sent on \`${mc.host}\``,
        fields: [{ name: 'Message', value: message }],
        color: 'neutral',
      });
    } catch (err) {
      logger.error('mc', `failed to send ad message: ${err.message}`);
    }
  }

  function startLoops() {
    if (ads) {
      const connection = bot;
      const controller = new AbortController();
      adAbort = controller;
      async function tick() {
        await sendAd(connection, controller.signal);
        if (!stopped && bot === connection) adTimer = setTimeout(tick, mc.adIntervalSeconds * 1000);
      }
      adTimer = setTimeout(tick, mc.adInitialDelaySeconds * 1000);
    }

    if (mc.antiAfkSeconds > 0) {
      afkTimer = setInterval(() => {
        if (!bot?.entity) return;
        try {
          bot.look(bot.entity.yaw + 0.8, bot.entity.pitch, false)?.catch?.(() => {});
          bot.swingArm('right');
        } catch {}
      }, mc.antiAfkSeconds * 1000);
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    logger.info('mc', `reconnecting in ${mc.reconnectDelaySeconds}s`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, mc.reconnectDelaySeconds * 1000);
  }

  function createBot(session) {
    const username = session?.selectedProfile.name ?? mc.username;
    const options = {
      host: mc.host,
      port: mc.port,
      username,
      auth: session ? createSessionAuth(session) : mc.auth,
      checkTimeoutInterval: mc.checkTimeoutSeconds * 1000,
      hideErrors: true,
    };
    if (mc.password && !session) options.password = mc.password;
    if (mc.version) options.version = mc.version;

    logger.info('mc', `connecting to ${mc.host}:${mc.port} as ${username} (${session ? 'session token' : mc.auth})`);

    try {
      bot = mineflayer.createBot(options);
    } catch (err) {
      logger.error('mc', `failed to connect: ${err.message}`);
      bot = null;
      scheduleReconnect();
      return;
    }

    bot.once('spawn', () => {
      if (stopped) return;
      spawned = true;
      kickedReason = null;
      logger.info('mc', `online: spawned on ${mc.host}`);
      notify('minecraftOnline', {
        title: 'Minecraft bot online',
        description: `**${bot.username}** joined \`${mc.host}\``,
        color: 'success',
      });
      startLoops();
    });

    bot.on('messagestr', (line) => {
      const parsed = parsePrivateMessage(line);
      if (parsed) handlePrivate(parsed.sender, parsed.message);
    });

    bot.on('whisper', (sender, message) => {
      handlePrivate(sender, message);
    });

    bot.on('kicked', (reason) => {
      kickedReason = formatReason(reason);
      logger.warn('mc', `kicked: ${kickedReason}`);
    });

    bot.on('error', (err) => {
      logger.error('mc', err.message);
    });

    bot.on('end', (reason) => {
      const wasSpawned = spawned;
      const kick = kickedReason;
      spawned = false;
      kickedReason = null;
      clearTimers();

      if (kick) {
        logger.warn('mc', `disconnected (kicked: ${kick})`);
      } else {
        logger.warn('mc', `disconnected (${reason ?? 'connection ended'})`);
      }

      bot = null;

      if (wasSpawned) {
        notify('minecraftOffline', {
          title: kick ? 'Minecraft bot kicked' : 'Minecraft bot offline',
          description: kick
            ? `**${username}** was kicked from \`${mc.host}\``
            : `**${username}** disconnected from \`${mc.host}\` (${reason ?? 'connection ended'})`,
          ...(kick ? { fields: [{ name: 'Reason', value: kick }] } : {}),
          color: kick ? 'warning' : 'error',
        });
      }

      scheduleReconnect();
    });
  }

  function connect() {
    if (stopped) return;

    if (!sessionConfigured()) {
      createBot(null);
      return;
    }

    loadSession()
      .then((session) => {
        if (stopped) return;
        sessionErrorLogged = false;
        createBot(session);
      })
      .catch((err) => {
        if (stopped) return;
        if (!sessionErrorLogged) {
          sessionErrorLogged = true;
          logger.error('mc', `could not load session: ${err.message}`);
          notify('errors', {
            title: 'Minecraft session error',
            description: err.message,
            color: 'error',
          });
        }
        scheduleReconnect();
      });
  }

  async function stop() {
    stopped = true;
    clearTimers();
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const current = bot;
    bot = null;
    if (!current) return;
    await new Promise((resolve) => {
      const timer = setTimeout(finish, 1000);
      function finish() {
        clearTimeout(timer);
        current.removeListener('end', finish);
        resolve();
      }
      current.once('end', finish);
      try {
        current.quit();
      } catch {
        finish();
      }
    });
  }

  connect();
  return { stop };
}
