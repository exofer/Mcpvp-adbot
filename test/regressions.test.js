import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import discord from 'discord.js-selfbot-v13';
import mineflayer from 'mineflayer';
import { createAdRotation } from '../src/ad-rotation.js';
import { createAiClient } from '../src/ai.js';
import { readDiscordControl, updateDiscordControl } from '../src/discord-controls.js';
import { startDiscordCore } from '../src/discord.js';
import { startMinecraftCore } from '../src/minecraft.js';
import { createNotifier } from '../src/notify.js';

const logger = { info() {}, warn() {}, error() {} };
const runNode = promisify(execFile);

async function mockAiEndpoint(t, respond = (res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content: 'reply' } }] }));
}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    respond(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

test('Minecraft retries a failed profile lookup and caches the successful lookup', { timeout: 2000 }, async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (fetch.mock.callCount() === 0) return new Response(null, { status: 503 });
    return Response.json({ id: '1234', name: 'test-user' });
  });
  const connections = new EventEmitter();
  t.mock.method(mineflayer, 'createBot', () => {
    const bot = new EventEmitter();
    bot.quit = () => bot.emit('end', 'test quit');
    connections.emit('connect', bot);
    return bot;
  });
  const firstConnection = once(connections, 'connect', { signal: t.signal });
  const core = startMinecraftCore({ minecraft: {
    privateMessagePatterns: [],
    session: { accessToken: 'test-token' },
    sessionProfileUrl: 'http://localhost/profile',
    sessionProfileTimeoutSeconds: 1,
    reconnectDelaySeconds: 0.01,
  } }, logger);
  t.after(() => core.stop());

  const [firstBot] = await firstConnection;
  assert.equal(fetch.mock.callCount(), 2);
  const secondConnection = once(connections, 'connect', { signal: t.signal });
  firstBot.emit('end', 'test disconnect');
  await secondConnection;
  assert.equal(fetch.mock.callCount(), 2);
});

test('a rejected Discord DM job lets queued DMs from the same sender continue', { timeout: 5000 }, async (t) => {
  t.mock.method(discord.Client.prototype, 'login', async () => {});
  const { requests, baseUrl } = await mockAiEndpoint(t);
  const errors = [];
  const core = startDiscordCore({ discord: {
    respondToDms: true,
    ai: { baseUrl, systemPrompt: 'system', model: 'test-model', historyLimit: 20 },
  } }, {
    ...logger,
    info(_scope, message) {
      if (message.endsWith('first DM')) throw new Error('unexpected DM failure');
    },
    error(_scope, message) { errors.push(message); },
  });
  t.after(() => core.stop());
  const replies = new EventEmitter();
  const reply = once(replies, 'send', { signal: t.signal });
  const author = { id: '123', username: 'test-user' };
  const channel = {
    type: 'DM',
    async sendTyping() {},
    async send(text) { replies.emit('send', text); },
  };
  core.client.emit('messageCreate', { author, channel, content: 'first DM' });
  core.client.emit('messageCreate', { author, channel, content: 'second DM' });

  assert.deepEqual(await reply, ['reply']);
  assert.deepEqual(requests[0].messages.map(({ content }) => content), ['system', 'second DM']);
  assert.deepEqual(errors, ['could not process DM from test-user: unexpected DM failure']);
});

test('Discord starts without an AI key when DM replies are disabled and flushes file logs on exit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcpvp-startup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'config.json');
  const logPath = join(directory, 'bot.log');
  const script = `
    import discord from ${JSON.stringify(import.meta.resolve('discord.js-selfbot-v13'))};
    discord.Client.prototype.login = async function () {
      console.log('mock Discord login');
      setImmediate(() => {
        this.user = { username: 'test-user', id: '123' };
        this.emit('ready');
        process.emit('SIGTERM', 'SIGTERM');
      });
    };
    await import(${JSON.stringify(new URL('../src/index.js', import.meta.url).href)});
  `;
  const config = {
    minecraft: { enabled: false },
    webhook: { enabled: false },
    logging: { file: logPath, timestamps: false, colors: false },
    discord: { token: 'test-token', acceptFriendRequests: true, respondToDms: false },
  };
  const run = () => spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: directory,
    encoding: 'utf8',
    env: {
      ...process.env,
      CONFIG_PATH: configPath,
      LOG_FILE: logPath,
      LOG_LEVEL: 'info',
      DISCORD_TOKEN: 'test-token',
      AI_PROVIDER: 'openai',
      AI_BASE_URL: 'https://api.openai.com/v1',
      AI_API_KEY: '',
    },
    timeout: 30000,
  });

  await writeFile(configPath, JSON.stringify(config));
  const started = run();
  assert.equal(started.status, 0, [started.error?.message, started.stdout, started.stderr].filter(Boolean).join('\n'));
  assert.match(started.stdout, /mock Discord login/);
  assert.match(await readFile(logPath, 'utf8'), /connecting to Discord\n.*awaiting connections\n.*online: logged in as test-user.*\n.*received SIGTERM, shutting down\n/);

  config.discord.respondToDms = true;
  await writeFile(configPath, JSON.stringify(config));
  const skipped = run();
  assert.equal(skipped.status, 1, [skipped.error?.message, skipped.stdout, skipped.stderr].filter(Boolean).join('\n'));
  assert.doesNotMatch(skipped.stdout, /mock Discord login/);
  assert.match(await readFile(logPath, 'utf8'), /discord core skipped: set discord\.ai\.apiKey.*\n.*no cores started/);
});

test('the optional AI input budget keeps the newest complete turns and always keeps the prompt and DM', async (t) => {
  const { requests, baseUrl } = await mockAiEndpoint(t);
  const system = { role: 'system', content: 'system' };
  const newest = { role: 'user', content: 'current' };
  const history = [
    { role: 'user', content: 'older DM' },
    { role: 'assistant', content: 'older reply' },
    { role: 'user', content: 'recent DM' },
    { role: 'assistant', content: 'recent reply' },
  ];
  const options = { baseUrl, systemPrompt: system.content, model: 'test-model' };

  await createAiClient(options).chat(history, newest.content);
  await createAiClient({ ...options, maxInputCharacters: 34 }).chat(history, newest.content);
  await createAiClient({ ...options, maxInputCharacters: 1 }).chat(history, newest.content);

  assert.deepEqual(requests.map(({ messages }) => messages), [
    [system, ...history, newest],
    [system, ...history.slice(2), newest],
    [system, newest],
  ]);
});

test('webhook shutdown waits for in-flight sends and cancels them at its deadline', async (t) => {
  const deliveries = [];
  const fetch = t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    const delivery = Promise.withResolvers();
    deliveries.push(delivery);
    signal.addEventListener('abort', () => delivery.reject(signal.reason), { once: true });
    return delivery.promise;
  });
  const warnings = [];
  const webhookLogger = { warn(_scope, message) { warnings.push(message); } };
  const options = { url: 'http://localhost/webhook' };
  const notifier = createNotifier(options, webhookLogger);
  notifier.notify('test');
  let drained = false;
  const closing = notifier.close().then(() => { drained = true; });
  await setImmediate();
  assert.equal(drained, false);
  notifier.notify('tooLate');
  assert.equal(fetch.mock.callCount(), 1);
  deliveries[0].resolve(new Response(null, { status: 204 }));
  await closing;
  assert.deepEqual(warnings, []);

  const slowNotifier = createNotifier(options, webhookLogger);
  const slowSend = slowNotifier.send({});
  await slowNotifier.close(10);
  await slowSend;
  assert.equal(fetch.mock.calls[1].arguments[1].signal.aborted, true);
  assert.match(warnings[0], /shutdown deadline reached with 1 delivery/);
});

test('Minecraft uses one private reply state across username casing and reports offline on stop', async (t) => {
  const sent = [];
  const events = [];
  const bot = Object.assign(new EventEmitter(), {
    username: 'TestBot',
    chat: (message) => sent.push(message),
    quit: () => setImmediate().then(() => bot.emit('end', 'test quit')),
  });
  t.mock.method(mineflayer, 'createBot', () => bot);
  const now = t.mock.method(Date, 'now', () => 10000);
  const core = startMinecraftCore({ minecraft: {
    privateMessagePatterns: [],
    username: 'TestBot',
    replyDedupeSeconds: 3,
    replyCooldownSeconds: 2,
    replyFirst: 'first reply',
    replySecond: 'second reply',
    whisperCommand: 'msg',
  } }, logger, { notify(event) { events.push(event); } });
  t.after(() => core.stop());
  bot.emit('spawn');
  bot.emit('whisper', 'TESTBOT', 'self');
  bot.emit('whisper', 'Player', 'hello');
  bot.emit('whisper', 'pLaYeR', 'cooldown');
  now.mock.mockImplementation(() => 12500);
  bot.emit('whisper', 'player', 'hello');
  bot.emit('whisper', 'PLAYER', 'new message');
  assert.deepEqual(sent, ['/msg Player first reply', '/msg PLAYER second reply']);
  await core.stop();
  assert.equal(events.at(-1), 'minecraftOffline');
});

test('Discord history includes delivered DM chunks and drops exchanges with no delivered reply', { timeout: 5000 }, async (t) => {
  t.mock.method(discord.Client.prototype, 'login', async () => {});
  const firstChunk = 'a'.repeat(2000);
  const longReply = `${firstChunk}\n${'b'.repeat(2000)}\nlast chunk`;
  const { requests, baseUrl } = await mockAiEndpoint(t, (res, count) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: count === 1 ? longReply : 'short reply' } }] }));
  });
  const notifications = new EventEmitter();
  const core = startDiscordCore({ discord: {
    respondToDms: true,
    ai: { baseUrl, systemPrompt: 'system', model: 'test-model', historyLimit: 20 },
  } }, logger, { notify(event, data) { notifications.emit(event, data); } });
  t.after(() => core.stop());
  const author = { id: '123', username: 'test-user' };
  async function sendDm(content, send) {
    const notified = once(notifications, 'discordDm', { signal: t.signal });
    core.client.emit('messageCreate', { author, content, channel: { type: 'DM', async sendTyping() {}, send } });
    return (await notified)[0];
  }

  const partial = await sendDm('first DM', async (chunk) => {
    if (chunk.startsWith('b')) throw new Error('chunk delivery failed');
  });
  const undelivered = await sendDm('second DM', async () => { throw new Error('delivery failed'); });
  await sendDm('third DM', async () => {});
  assert.equal(partial.color, 'warning');
  assert.equal(partial.fields[0].value, `${firstChunk}\nlast chunk`);
  assert.equal(undelivered.fields[0].value, 'No reply delivered.');
  assert.deepEqual(requests[2].messages.map(({ content }) => content), [
    'system', 'first DM', `${firstChunk}\nlast chunk`, 'third DM',
  ]);
});

test('AI requests wait for a concurrency slot and a timed-out call releases it', { timeout: 5000 }, async (t) => {
  const firstRequest = Promise.withResolvers();
  const { requests, baseUrl } = await mockAiEndpoint(t, (res, count) => {
    if (count === 1) {
      firstRequest.resolve();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'reply' } }] }));
  });
  const ai = createAiClient({
    baseUrl, systemPrompt: 'system', model: 'test-model', maxConcurrentRequests: 1, requestTimeoutSeconds: 0.8,
  });
  const timedOut = assert.rejects(ai.chat([], 'first DM'), /timeout|aborted/i);
  const next = ai.chat([], 'second DM');
  await firstRequest.promise;
  await setImmediate();
  assert.equal(requests.length, 1);
  await timedOut;
  assert.equal(await next, 'reply');
  assert.deepEqual(requests.map(({ messages }) => messages.at(-1).content), ['first DM', 'second DM']);
});

test('the preview CLI reads the configured prompt and reports provider usage', { timeout: 15000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcpvp-preview-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { requests, baseUrl } = await mockAiEndpoint(t, (res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { content: 'preview reply' } }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    }));
  });
  await writeFile(join(directory, 'config.json'), JSON.stringify({ discord: { ai: { systemPromptFile: 'prompt.txt' } } }));
  await writeFile(join(directory, 'prompt.txt'), 'custom\nsystem prompt');
  const script = fileURLToPath(new URL('../src/preview.js', import.meta.url));
  const { stdout, stderr } = await runNode(process.execPath, [script, 'sample DM'], {
    cwd: directory,
    env: { ...process.env, CONFIG_PATH: 'config.json', AI_PROVIDER: 'openai', AI_BASE_URL: baseUrl, AI_MODEL: 'preview-model' },
    signal: t.signal,
  });
  assert.equal(stdout.trim(), 'preview reply');
  assert.match(stderr, /Model: preview-model\nTokens: 12 input, 3 output, 15 total/);
  assert.deepEqual(requests[0].messages, [
    { role: 'system', content: 'custom\nsystem prompt' },
    { role: 'user', content: 'sample DM' },
  ]);
});

test('Discord batches rapid DMs, paces split replies, and omits their text from metadata webhooks', { timeout: 5000 }, async (t) => {
  t.mock.method(discord.Client.prototype, 'login', async () => {});
  let generatedAt;
  const { requests, baseUrl } = await mockAiEndpoint(t, (res) => {
    res.setHeader('content-type', 'application/json');
    generatedAt = performance.now();
    res.end(JSON.stringify({ choices: [{ message: { content: `${'a'.repeat(2000)}\nprivate reply` } }] }));
  });
  const notifications = new EventEmitter();
  const core = startDiscordCore({
    webhook: { dmContent: 'metadata' },
    discord: {
      respondToDms: true,
      dmBatchWindowMs: 15,
      replyDelayMinMs: 35,
      replyDelayMaxMs: 35,
      replyChunkDelayMs: 35,
      ai: { baseUrl, systemPrompt: 'system', model: 'test-model', historyLimit: 20 },
    },
  }, logger, { notify(event, data) { notifications.emit(event, data); } });
  t.after(() => core.stop());

  const sendTimes = [];
  const author = { id: '123', username: 'test-user' };
  const channel = { type: 'DM', async sendTyping() {}, async send() { sendTimes.push(performance.now()); } };
  const notified = once(notifications, 'discordDm', { signal: t.signal });
  core.client.emit('messageCreate', { author, channel, content: 'first private DM' });
  core.client.emit('messageCreate', { author, channel, content: 'second private DM' });

  const [notice] = await notified;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].messages.at(-1).content, 'first private DM\nsecond private DM');
  assert.equal(sendTimes.length, 2);
  assert.ok(sendTimes[0] - generatedAt >= 30);
  assert.ok(sendTimes[1] - sendTimes[0] >= 30);
  assert.equal(notice.description, '**test-user**');
  assert.deepEqual(notice.fields.map(({ value }) => value), ['2', '2']);
  assert.doesNotMatch(JSON.stringify(notice), /private DM|private reply/);
});

test('Discord controls suppress an in-flight reply and reset only the selected conversation', { timeout: 5000 }, async (t) => {
  const controlDirectory = await mkdtemp(join(tmpdir(), 'mcpvp-controls-'));
  t.after(() => rm(controlDirectory, { recursive: true, force: true }));
  t.mock.method(discord.Client.prototype, 'login', async () => {});
  const inFlight = Promise.withResolvers();
  function complete(res) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'reply' } }] }));
  }
  const { requests, baseUrl } = await mockAiEndpoint(t, (res, count) => {
    if (count === 1) inFlight.resolve(res);
    else complete(res);
  });
  const notifications = new EventEmitter();
  const core = startDiscordCore({ discord: {
    respondToDms: true,
    controlDirectory,
    ai: { baseUrl, systemPrompt: 'system', model: 'test-model', historyLimit: 20 },
  } }, logger, { notify(event, data) { notifications.emit(event, data); } });
  t.after(() => core.stop());
  const delivered = [];
  function emitDm(id, content) {
    const author = { id, username: `user-${id}` };
    const channel = { type: 'DM', async sendTyping() {}, async send() { delivered.push(content); } };
    core.client.emit('messageCreate', { author, channel, content });
  }
  async function sendDm(id, content) {
    const notified = once(notifications, 'discordDm', { signal: t.signal });
    emitDm(id, content);
    const [notice] = await notified;
    assert.equal(notice.description, `**user-${id}**: ${content}`);
  }

  emitDm('123', 'interrupted DM');
  const first = await inFlight.promise;
  await updateDiscordControl(controlDirectory, 'pause', '123');
  complete(first);
  await sendDm('456', 'other user seed');
  await updateDiscordControl(controlDirectory, 'resume', '123');
  await sendDm('123', 'first exchange');
  await updateDiscordControl(controlDirectory, 'clear', '123');
  await sendDm('123', 'after clear');
  await sendDm('456', 'other user follow-up');
  assert.deepEqual(delivered, ['other user seed', 'first exchange', 'after clear', 'other user follow-up']);
  assert.deepEqual(requests.at(-2).messages.map(({ content }) => content), ['system', 'after clear']);
  assert.deepEqual(requests.at(-1).messages.map(({ content }) => content), ['system', 'other user seed', 'reply', 'other user follow-up']);
});

test('the Discord control CLI and bot share the configured state directory', { timeout: 15000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcpvp-control-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'custom.json'), JSON.stringify({ discord: { controlDirectory: 'controls' } }));
  const script = fileURLToPath(new URL('../src/discord-control-cli.js', import.meta.url));
  const options = { cwd: directory, env: { ...process.env, CONFIG_PATH: 'custom.json' }, signal: t.signal };
  const readState = () => readDiscordControl(join(directory, 'controls'), '123');
  await runNode(process.execPath, [script, 'pause', '123'], options);
  assert.equal((await readState()).paused, true);
  await runNode(process.execPath, [script, 'clear', '123'], options);
  const cleared = await readState();
  assert.equal(cleared.paused, true);
  assert.ok(cleared.historyVersion);
  await runNode(process.execPath, [script, 'resume', '123'], options);
  const resumed = await readState();
  assert.equal(resumed.paused, false);
  assert.equal(resumed.historyVersion, cleared.historyVersion);
});

test('Minecraft ads rotate through overnight windows and reload live while retaining valid data on errors', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcpvp-ads-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'ads.json');
  const schedule = { messages: ['first', 'second'], timeZone: 'Australia/Adelaide', activeHours: [{ start: '22:00', end: '02:00' }] };
  const warnings = [];
  const rotation = createAdRotation({ adScheduleFile: file }, { warn(_scope, message) { warnings.push(message); } });
  await writeFile(file, JSON.stringify(schedule));
  const atLocalMidnight = new Date('2026-07-01T14:30:00Z');
  const atLocalTwo = new Date('2026-07-01T16:30:00Z');
  assert.equal(await rotation.nextMessage(atLocalTwo), null);
  assert.equal(await rotation.nextMessage(atLocalMidnight), 'first');
  assert.equal(await rotation.nextMessage(atLocalMidnight), 'second');
  await writeFile(file, '{');
  assert.equal(await rotation.nextMessage(atLocalMidnight), 'first');
  assert.equal(await rotation.nextMessage(atLocalMidnight), 'second');
  assert.equal(warnings.length, 1);
  await writeFile(file, JSON.stringify({ ...schedule, messages: ['updated'], activeHours: [] }));
  assert.equal(await rotation.nextMessage(atLocalTwo), 'updated');
  await writeFile(file, JSON.stringify({ ...schedule, messages: [] }));
  assert.equal(await rotation.nextMessage(atLocalMidnight), null);
});

test('the Minecraft ad loop picks up updated copy without reconnecting', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mcpvp-ads-loop-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'ads.json');
  await writeFile(file, JSON.stringify({ messages: ['first ad'] }));
  const sent = new EventEmitter();
  const bot = Object.assign(new EventEmitter(), {
    username: 'TestBot',
    chat: (message) => sent.emit(message),
    quit: () => bot.emit('end', 'test quit'),
  });
  const createBot = t.mock.method(mineflayer, 'createBot', () => bot);
  const core = startMinecraftCore({ minecraft: {
    username: 'TestBot',
    privateMessagePatterns: [],
    adScheduleFile: file,
    adInitialDelaySeconds: 0,
    adIntervalSeconds: 0.03,
  } }, logger);
  t.after(() => core.stop());
  const first = once(sent, 'first ad', { signal: t.signal });
  bot.emit('spawn');
  await first;
  const updated = once(sent, 'updated ad', { signal: t.signal });
  await writeFile(file, JSON.stringify({ messages: ['updated ad'] }));
  await updated;
  assert.equal(createBot.mock.callCount(), 1);
  await core.stop();
});
