const COLORS = {
  info: 0x5865f2,
  success: 0x57f287,
  warning: 0xfee75c,
  error: 0xed4245,
  neutral: 0x99aab5,
};

function truncate(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function isUsableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) && !/YOUR_/i.test(url);
}

export function createNotifier(config = {}, logger) {
  const url = config.url ?? '';
  const events = config.events ?? {};
  const pending = new Set();
  const shutdown = new AbortController();
  let enabled = Boolean(config.enabled ?? true) && isUsableUrl(url);

  if ((config.enabled ?? true) && !enabled) {
    logger?.warn('webhook', 'notifications skipped: set webhook.url to a Discord webhook URL');
  }

  async function deliver(payload) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([
          shutdown.signal,
          AbortSignal.timeout(Math.ceil((config.timeoutSeconds ?? 10) * 1000)),
        ]),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        if (!shutdown.signal.aborted) {
          logger?.warn('webhook', `delivery failed (${res.status}): ${truncate(body, 200)}`);
        }
      }
    } catch (err) {
      if (!shutdown.signal.aborted) logger?.warn('webhook', `delivery error: ${err.message}`);
    }
  }

  function send(payload) {
    if (!enabled) return Promise.resolve();
    const request = deliver(payload).finally(() => pending.delete(request));
    pending.add(request);
    return request;
  }

  async function close(timeoutMs = 2000) {
    enabled = false;
    if (!pending.size) return;

    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([Promise.allSettled(pending), deadline]);
    clearTimeout(timer);
    if (pending.size && !shutdown.signal.aborted) {
      shutdown.abort();
      logger?.warn('webhook', `shutdown deadline reached with ${pending.size} delivery attempt(s) in progress`);
    }
  }

  function notify(event, { title, description = '', color = 'info', fields = [] } = {}) {
    if (!enabled) return;
    if (events[event] === false) return;

    const embed = {
      color: COLORS[color] ?? COLORS.info,
      title: truncate(title ?? event, 256),
      timestamp: new Date().toISOString(),
      footer: { text: truncate(config.footer || 'MCPVP AdBot', 2048) },
    };
    if (description) embed.description = truncate(description, 4096);
    if (fields.length) {
      embed.fields = fields.slice(0, 25).map((field) => ({
        name: truncate(field.name || 'Field', 256),
        value: truncate(field.value || '-', 1024) || '-',
        inline: Boolean(field.inline),
      }));
    }

    const payload = {
      username: truncate(config.username || 'MCPVP AdBot', 80),
      allowed_mentions: { parse: [] },
      embeds: [embed],
    };
    if (config.avatarUrl) payload.avatar_url = config.avatarUrl;

    send(payload);
  }

  return {
    notify,
    send,
    close,
    get enabled() {
      return enabled;
    },
  };
}
