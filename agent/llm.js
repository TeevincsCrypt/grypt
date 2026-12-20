// Minimal OpenAI-compatible chat client for Groq (used by the example agent
// and the demo merchant). Set GROQ_API_KEY; GROQ_MODEL picks the model.

const BASE = process.env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1';
export const MODEL = process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b';

export function llmEnabled() {
  return (process.env.GRYPT_LLM ?? 'on') !== 'off';
}

/**
 * Sends a chat completion. Returns the assistant message object when `tools`
 * are given, else the text content.
 */
export async function groqChat(messages, { tools, maxTokens = 1024, temperature = 0.2 } = {}) {
  if (!llmEnabled()) throw new Error('LLM disabled');
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // In sandboxes with an injecting proxy the placeholder is replaced.
      authorization: `Bearer ${process.env.GROQ_API_KEY ?? 'gsk_placeholder'}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages,
      max_tokens: maxTokens,
      temperature,
      ...(tools ? { tools, tool_choice: 'auto' } : {}),
      ...(/gpt-oss/.test(MODEL) ? { reasoning_effort: 'low' } : {}),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const msg = data.choices?.[0]?.message;
  if (!msg) throw new Error('LLM returned no message');
  if (!tools && !msg.content?.trim()) throw new Error('LLM returned empty content');
  return tools ? msg : msg.content;
}
