import OpenAI from 'openai';

function trimHistory(history, availableCharacters) {
  // Discord stores history as complete user/assistant pairs, oldest first.
  let start = history.length;
  while (start >= 2) {
    const turnLength = history[start - 2].content.length + history[start - 1].content.length;
    if (turnLength > availableCharacters) break;
    availableCharacters -= turnLength;
    start -= 2;
  }
  return history.slice(start);
}

export function createAiClient(aiConfig) {
  const { maxConcurrentRequests = 0, requestTimeoutSeconds = 0 } = aiConfig;
  const client = new OpenAI({
    apiKey: aiConfig.apiKey || 'unused',
    ...(aiConfig.baseUrl ? { baseURL: aiConfig.baseUrl } : {}),
  });
  let activeRequests = 0;
  const waitingRequests = [];

  async function chatWithUsage(history, userMessage) {
    const { systemPrompt, maxInputCharacters } = aiConfig;
    const recentHistory = maxInputCharacters > 0
      ? trimHistory(history, maxInputCharacters - systemPrompt.length - userMessage.length)
      : history;
    const messages = [
      { role: 'system', content: systemPrompt },
      ...recentHistory,
      { role: 'user', content: userMessage },
    ];

    if (maxConcurrentRequests > 0) {
      if (activeRequests < maxConcurrentRequests) {
        activeRequests++;
      } else {
        await new Promise((resolve) => waitingRequests.push(resolve));
      }
    }

    try {
      const requestOptions = requestTimeoutSeconds > 0
        ? { signal: AbortSignal.timeout(Math.ceil(requestTimeoutSeconds * 1000)) }
        : undefined;
      const completion = await client.chat.completions.create({
        model: aiConfig.model,
        messages,
        max_tokens: aiConfig.maxTokens,
        temperature: aiConfig.temperature,
      }, requestOptions);

      const text = completion.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error('AI returned an empty response');
      return { text, usage: completion.usage };
    } finally {
      if (maxConcurrentRequests > 0) {
        const next = waitingRequests.shift();
        if (next) next();
        else activeRequests--;
      }
    }
  }

  async function chat(history, userMessage) {
    return (await chatWithUsage(history, userMessage)).text;
  }

  return { chat, chatWithUsage };
}
