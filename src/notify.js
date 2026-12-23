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
  let enabled = Boolean(config.enabled ?? true) && isUsableUrl(url);

  if ((config.enabled ?? true) && !enabled) {
    logger?.warn('webhook', 'notifications skipped: set webhook.url to a Discord webhook URL');
  }

  async function send(payload) {
    if (!enabled) return;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout((config.timeoutSeconds ?? 10) * 1000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        logger?.warn('webhook', `delivery failed (${res.status}): ${truncate(body, 200)}`);
      }
    } catch (err) {
      logger?.warn('webhook', `delivery error: ${err.message}`);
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
    get enabled() {
      return enabled;
    },
  };
}
