# MCPVP AdBot

The project is tested on Node.js 24. Install the locked dependencies with `npm ci`, copy `config.example.json` to `config.json`, and fill in the settings for the cores you want to run. Start the bot with `npm start`.

`discord.ai.systemPrompt` accepts a string or an array of lines. Set `discord.ai.systemPromptFile` to a UTF-8 file to use its contents instead. Relative prompt file paths are resolved from the configuration file's directory.

Optional Discord AI settings in `discord.ai` default to `0` (disabled).

| Setting | Effect |
|---|---|
| `maxInputCharacters` | Removes the oldest complete exchanges from an AI request to fit the character budget where possible. The system prompt and latest DM are always included. |
| `requestTimeoutSeconds` | Limits how long an active AI request can take, including retries. Time spent waiting for a concurrency slot is excluded. A timed-out request uses the configured fallback reply. |
| `maxConcurrentRequests` | Limits the number of simultaneous AI requests across Discord users. Requests waiting for a slot are admitted in order. Replies still run in order for each sender. |

Run `npm test` to check the bot with mocked services. CI runs `npm ci` and `npm test` on Node.js 24. Use those commands to verify each dependency update.
