# MCPVP AdBot

The project is tested on Node.js 24. Install the locked dependencies with `npm ci`, copy `config.example.json` to `config.json`, and fill in the settings for the cores you want to run. Start the bot with `npm start`.

`discord.ai.systemPrompt` accepts a string or an array of lines. Set `discord.ai.systemPromptFile` to a UTF-8 file to use its contents instead. Relative prompt file paths are resolved from the configuration file's directory.

## Preview an AI reply

Run `npm run preview -- "What's the server like?"` or pipe a multiline sample into `npm run preview`. The command sends the sample to the configured AI provider, prints the reply, and shows token usage if the provider reports it. Discord, Minecraft, and webhooks stay disconnected during the preview.

## Manage Discord conversations

Run these on the machine running the bot, using the same `CONFIG_PATH` if you set one. Replace `123456789` with the recipient's Discord user ID.

```sh
npm run discord:control -- pause 123456789
npm run discord:control -- clear 123456789
npm run discord:control -- resume 123456789
```

Pause suppresses automatic replies for that user. Resume applies to new DMs, and clear removes prior messages from that user's AI context. Controls take effect without restarting and are stored in `discord.controlDirectory`, which defaults to `.discord-controls` alongside `config.json`.

Set `discord.dmBatchWindowMs` to `2000` to combine messages from the same person that arrive within two seconds of their first DM. The default `0` sends each DM to the AI separately. Replies wait a random 700–1600 ms after generation by default, and split replies wait 500 ms between parts. Adjust `replyDelayMinMs`, `replyDelayMaxMs`, and `replyChunkDelayMs` under `discord`. Set all three to `0` for immediate delivery.

Set `webhook.dmContent` to `full` (default), `preview` (up to 120 characters of the incoming text and reply), or `metadata` (sender and delivery counts). This controls Discord DM webhooks. Local logs can still include DM text.

## Schedule Minecraft ads

Set `minecraft.adScheduleFile` to a JSON file beside `config.json`, for example `ads.json`.

```json
{
  "messages": ["Join us for weekend matches!", "New here? Ask about the arena."],
  "timeZone": "Australia/Adelaide",
  "activeHours": [{ "start": "18:00", "end": "01:00" }]
}
```

The bot checks the file at each existing ad interval and rotates through the messages in order while a window is active. Overnight windows run across midnight, and `timeZone` defaults to `UTC`. Empty `activeHours` allows ads at any time. Empty `messages` pauses ads. If an edit is invalid, the bot keeps using the last valid schedule. An inline `minecraft.adSchedule` uses the same format. Without either schedule setting, the bot uses `minecraft.adMessage`.

## AI limits and testing

Optional Discord AI settings in `discord.ai` default to `0` (disabled).

| Setting | Effect |
|---|---|
| `maxInputCharacters` | Removes the oldest complete exchanges from an AI request to fit the character budget where possible. The system prompt and latest DM are always included. |
| `requestTimeoutSeconds` | Limits how long an active AI request can take, including retries. Time spent waiting for a concurrency slot is excluded. A timed-out request uses the configured fallback reply. |
| `maxConcurrentRequests` | Limits the number of simultaneous AI requests across Discord users. Requests waiting for a slot are admitted in order. Replies still run in order for each sender. |

Run `npm test` to check the bot with mocked services. CI runs `npm ci` and `npm test` on Node.js 24. Use those commands to verify each dependency update.
