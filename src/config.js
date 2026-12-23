import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

try {
  process.loadEnvFile();
} catch {}

const configPath = resolve(process.env.CONFIG_PATH ?? 'config.json');

if (!existsSync(configPath)) {
  throw new Error(`Config not found at ${configPath}. Copy config.example.json to config.json and fill it in.`);
}

let raw;
try {
  raw = JSON.parse(readFileSync(configPath, 'utf8'));
} catch (err) {
  throw new Error(`Failed to parse ${configPath}: ${err.message}`);
}

function num(value, fallback, min = -Infinity, max = Infinity) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const mc = raw.minecraft ?? {};
const dc = raw.discord ?? {};
const ai = dc.ai ?? {};
const lg = raw.logging ?? {};
const wh = raw.webhook ?? {};

const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
const GOOGLE_DEFAULT_MODEL = 'gemini-2.5-flash';

function resolveAi() {
  const envGeminiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  const envOpenAiKey = process.env.AI_API_KEY;
  const rawProvider = process.env.AI_PROVIDER ?? ai.provider ?? (envGeminiKey && !envOpenAiKey ? 'google' : 'openai');
  const provider = String(rawProvider).toLowerCase();
  const requestedModel = process.env.AI_MODEL ?? ai.model ?? '';

  if (['google', 'gemini', 'google-ai', 'google-ai-studio', 'aistudio'].includes(provider)) {
    const model = !requestedModel || /^(gpt-|chatgpt-|o\d)/i.test(requestedModel) ? GOOGLE_DEFAULT_MODEL : requestedModel;
    return {
      provider: 'google',
      baseUrl: process.env.AI_BASE_URL ?? GOOGLE_BASE_URL,
      apiKey: envGeminiKey ?? envOpenAiKey ?? ai.apiKey ?? '',
      model,
    };
  }

  let baseUrl = process.env.AI_BASE_URL ?? (ai.baseUrl || OPENAI_BASE_URL);
  if (/generativelanguage\.googleapis\.com/i.test(baseUrl)) baseUrl = OPENAI_BASE_URL;
  let model = requestedModel;
  if (/api\.openai\.com/i.test(baseUrl) && (!model || /^gemini/i.test(model))) model = 'gpt-4o-mini';

  return {
    provider: provider || 'openai',
    baseUrl,
    apiKey: envOpenAiKey ?? ai.apiKey ?? '',
    model: model || 'gpt-4o-mini',
  };
}

const resolvedAi = resolveAi();

export const config = {
  logging: {
    level: process.env.LOG_LEVEL ?? lg.level ?? 'info',
    timestamps: lg.timestamps ?? true,
    colors: lg.colors ?? 'auto',
    file: process.env.LOG_FILE ?? lg.file ?? '',
  },
  webhook: {
    enabled: wh.enabled ?? true,
    url: process.env.WEBHOOK_URL ?? wh.url ?? '',
    username: wh.username ?? 'MCPVP AdBot',
    avatarUrl: wh.avatarUrl ?? '',
    footer: wh.footer ?? 'MCPVP AdBot',
    events: {
      minecraftOnline: true,
      minecraftOffline: true,
      minecraftAdSent: false,
      minecraftPrivateReply: true,
      discordOnline: true,
      discordFriendAccepted: true,
      discordDm: true,
      errors: true,
      ...(wh.events ?? {}),
    },
  },
  minecraft: {
    enabled: mc.enabled ?? true,
    host: mc.host || 'mcpvp.club',
    port: num(mc.port, 25565, 1, 65535),
    username: process.env.MC_USERNAME ?? mc.username ?? 'AdBot',
    auth: mc.auth || 'offline',
    password: process.env.MC_PASSWORD ?? mc.password ?? '',
    version: mc.version || undefined,
    session: mc.session ?? null,
    sessionFile: process.env.MC_SESSION_FILE ?? mc.sessionFile ?? '',
    ssid: process.env.MC_SSID ?? mc.ssid ?? '',
    adMessage: mc.adMessage ?? '',
    adIntervalSeconds: num(mc.adIntervalSeconds, 120, 5),
    adInitialDelaySeconds: num(mc.adInitialDelaySeconds, 5, 0),
    replyFirst: mc.replyFirst ?? '',
    replySecond: mc.replySecond ?? '',
    whisperCommand: mc.whisperCommand || 'msg',
    replyCooldownSeconds: num(mc.replyCooldownSeconds, 3, 0),
    antiAfkSeconds: num(mc.antiAfkSeconds, 30, 0),
    reconnectDelaySeconds: num(mc.reconnectDelaySeconds, 10, 1),
    privateMessagePatterns: Array.isArray(mc.privateMessagePatterns) ? mc.privateMessagePatterns : [],
  },
  discord: {
    enabled: dc.enabled ?? true,
    token: process.env.DISCORD_TOKEN ?? dc.token ?? '',
    acceptFriendRequests: dc.acceptFriendRequests ?? true,
    friendGreeting: dc.friendGreeting ?? '',
    respondToDms: dc.respondToDms ?? true,
    ai: {
      provider: resolvedAi.provider,
      baseUrl: resolvedAi.baseUrl,
      apiKey: resolvedAi.apiKey,
      model: resolvedAi.model,
      systemPrompt:
        ai.systemPrompt ?? 'You are a friendly person chatting with people on Discord. Keep replies short and natural.',
      maxTokens: num(ai.maxTokens, 400, 1),
      temperature: num(ai.temperature, 0.8, 0, 2),
      historyLimit: num(ai.historyLimit, 20, 0, 500),
      fallbackReply: ai.fallbackReply ?? "Sorry, I can't reply right now. Try again in a moment.",
    },
  },
};
