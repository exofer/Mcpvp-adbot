import OpenAI from 'openai';

export function createAiClient(aiConfig) {
  const client = new OpenAI({
    apiKey: aiConfig.apiKey || 'unused',
    ...(aiConfig.baseUrl ? { baseURL: aiConfig.baseUrl } : {}),
  });

  async function chat(history, userMessage) {
    const messages = [
      { role: 'system', content: aiConfig.systemPrompt },
      ...history,
      { role: 'user', content: userMessage },
    ];

    const completion = await client.chat.completions.create({
      model: aiConfig.model,
      messages,
      max_tokens: aiConfig.maxTokens,
      temperature: aiConfig.temperature,
    });

    const text = completion.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('AI returned an empty response');
    return text;
  }

  return { chat };
}
