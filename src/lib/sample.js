// Ask Claude through the Anthropic API. Replaces claude.use('sample') from the artifacts.

export async function sample(env, { prompt, json = false, maxTokens = 2000 }) {
  if (!env.ANTHROPIC_API_KEY) { const e = new Error('ANTHROPIC_API_KEY is not set on the Worker'); e.code = 'not_granted'; throw e; }
  if (typeof prompt !== 'string' || !prompt.trim()) { const e = new Error('prompt is required'); e.code = 'invalid_argument'; throw e; }
  if (prompt.length > 60_000) { const e = new Error('prompt is too long'); e.code = 'invalid_argument'; throw e; }
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
      max_tokens: Math.min(Number(maxTokens) || 2000, 8000),
      ...(json ? { system: 'Reply with a single JSON value only. No prose, no code fences.' } : {}),
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (res.status === 429) { const e = new Error('rate limited'); e.code = 'rate_limited'; throw e; }
  if (!res.ok) { const e = new Error(`Anthropic API: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`); e.code = 'upstream_error'; throw e; }
  const out = await res.json();
  const text = (out.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!json) return { text };
  const m = text.match(/[[{][\s\S]*[\]}]/);
  try { return { json: JSON.parse(m ? m[0] : text) }; }
  catch { const e = new Error('Claude did not return valid JSON'); e.code = 'bad_output'; throw e; }
}
