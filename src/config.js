import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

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
const DEFAULT_SESSION_PROFILE_URL = 'https://api.minecraftservices.com/minecraft/profile';

function urlRequiresApiKey(baseUrl) {
  return !baseUrl || /api\.openai\.com|generativelanguage\.googleapis\.com/i.test(baseUrl);
}

function resolveAi() {
  const envGeminiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  const envOpenAiKey = process.env.AI_API_KEY;
  const rawProvider = process.env.AI_PROVIDER ?? ai.provider ?? (envGeminiKey && !envOpenAiKey ? 'google' : 'openai');
  const provider = String(rawProvider).toLowerCase();
  const requestedModel = process.env.AI_MODEL ?? ai.model ?? '';

  if (['google', 'gemini', 'google-ai', 'google-ai-studio', 'aistudio'].includes(provider)) {
    const model = !requestedModel || /^(gpt-|chatgpt-|o\d)/i.test(requestedModel) ? GOOGLE_DEFAULT_MODEL : requestedModel;
    const baseUrl = process.env.AI_BASE_URL ?? GOOGLE_BASE_URL;
    return {
      provider: 'google',
      baseUrl,
      apiKey: envGeminiKey ?? envOpenAiKey ?? ai.apiKey ?? '',
      model,
      requiresApiKey: urlRequiresApiKey(baseUrl),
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
    requiresApiKey: urlRequiresApiKey(baseUrl),
  };
}

const resolvedAi = resolveAi();

export function isUnset(value) {
  if (!value) return true;
  const v = String(value).trim();
  return !v || /^YOUR_/i.test(v) || /^sk-xxx/i.test(v) || v.toLowerCase() === 'changeme';
}

const dmContent = wh.dmContent ?? 'full';
if (!['full', 'preview', 'metadata'].includes(dmContent)) {
  throw new Error('webhook.dmContent must be full, preview, or metadata');
}
const replyDelayMinMs = Math.floor(num(dc.replyDelayMinMs, 700, 0, 60000));

function resolveSystemPrompt() {
  const { systemPrompt, systemPromptFile } = ai;

  if (systemPromptFile != null && typeof systemPromptFile !== 'string') {
    throw new Error('discord.ai.systemPromptFile must be a file path string');
  }
  if (systemPromptFile) {
    const promptPath = resolve(dirname(configPath), systemPromptFile);
    try {
      return readFileSync(promptPath, 'utf8');
    } catch (err) {
      throw new Error(`Failed to read discord.ai.systemPromptFile at ${promptPath}: ${err.message}`, { cause: err });
    }
  }

  if (systemPrompt == null) {
    return 'You are a friendly person chatting with people on Discord. Keep replies short and natural.';
  }
  if (typeof systemPrompt === 'string') return systemPrompt;
  if (Array.isArray(systemPrompt) && systemPrompt.every((line) => typeof line === 'string')) {
    return systemPrompt.join('\n');
  }
  throw new Error('discord.ai.systemPrompt must be a string or an array of strings');
}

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
    footer: wh.footer ?? wh.username ?? 'MCPVP AdBot',
    timeoutSeconds: num(wh.timeoutSeconds, 10, 1),
    dmContent,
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
    sessionProfileUrl: process.env.MC_SESSION_PROFILE_URL ?? mc.sessionProfileUrl ?? DEFAULT_SESSION_PROFILE_URL,
    sessionProfileTimeoutSeconds: num(mc.sessionProfileTimeoutSeconds, 10, 1),
    adMessage: mc.adMessage ?? '',
    adSchedule: mc.adSchedule,
    adScheduleFile: mc.adScheduleFile ? resolve(dirname(configPath), mc.adScheduleFile) : '',
    adIntervalSeconds: num(mc.adIntervalSeconds, 120, 5),
    adInitialDelaySeconds: num(mc.adInitialDelaySeconds, 5, 0),
    replyFirst: mc.replyFirst ?? '',
    replySecond: mc.replySecond ?? '',
    whisperCommand: mc.whisperCommand || 'msg',
    replyCooldownSeconds: num(mc.replyCooldownSeconds, 3, 0),
    replyDedupeSeconds: num(mc.replyDedupeSeconds, 3, 0),
    checkTimeoutSeconds: num(mc.checkTimeoutSeconds, 65, 5),
    antiAfkSeconds: num(mc.antiAfkSeconds, 30, 0),
    reconnectDelaySeconds: num(mc.reconnectDelaySeconds, 10, 1),
    useDefaultPrivatePatterns: mc.useDefaultPrivatePatterns ?? true,
    privateMessagePatterns: Array.isArray(mc.privateMessagePatterns) ? mc.privateMessagePatterns : [],
  },
  discord: {
    enabled: dc.enabled ?? true,
    token: process.env.DISCORD_TOKEN ?? dc.token ?? '',
    acceptFriendRequests: dc.acceptFriendRequests ?? true,
    friendGreeting: dc.friendGreeting ?? '',
    respondToDms: dc.respondToDms ?? true,
    controlDirectory: resolve(dirname(configPath), dc.controlDirectory || '.discord-controls'),
    dmBatchWindowMs: Math.floor(num(dc.dmBatchWindowMs, 0, 0, 60000)),
    replyDelayMinMs,
    replyDelayMaxMs: Math.floor(num(dc.replyDelayMaxMs, Math.max(replyDelayMinMs, 1600), replyDelayMinMs, 60000)),
    replyChunkDelayMs: Math.floor(num(dc.replyChunkDelayMs, 500, 0, 60000)),
    ai: {
      provider: resolvedAi.provider,
      baseUrl: resolvedAi.baseUrl,
      apiKey: resolvedAi.apiKey,
      model: resolvedAi.model,
      requiresApiKey: resolvedAi.requiresApiKey,
      systemPrompt: resolveSystemPrompt(),
      maxTokens: num(ai.maxTokens, 400, 1),
      temperature: num(ai.temperature, 0.8, 0, 2),
      historyLimit: num(ai.historyLimit, 20, 0, 500),
      maxInputCharacters: Math.floor(num(ai.maxInputCharacters, 0, 0)),
      requestTimeoutSeconds: num(ai.requestTimeoutSeconds, 0, 0, 2147483),
      maxConcurrentRequests: Math.floor(num(ai.maxConcurrentRequests, 0, 0)),
      fallbackReply: ai.fallbackReply ?? "Sorry, I can't reply right now. Try again in a moment.",
    },
  },
};
