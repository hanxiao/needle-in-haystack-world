// Model client: one endpoint, either OpenAI-compatible or Anthropic-compatible.
//
// The agent's whole contract with a model is: four JPEGs, a short state line, a task, and a
// request for one JSON object. Nothing else is sent, and no field of the reply is trusted.
const DEFAULT_MAX_TOKENS = 500;

export function makeModel({ endpoint, api = 'openai', model, key, headers = {}, maxTokens = DEFAULT_MAX_TOKENS, thinking = 'off', thinkingBudget = 1024 }) {
  if (!endpoint) throw new Error('--endpoint is required');
  if (!model) throw new Error('--model is required');
  const base = endpoint.replace(/\/+$/, '');
  const isAnthropic = api === 'anthropic' || /\/messages$/.test(base) || /anthropic/.test(api);
  const wantThinking = thinking !== 'off' && thinking !== '0' && thinking !== 'false';
  const budget = Math.max(1024, Number(thinkingBudget) || 1024);
  const cap = wantThinking ? Math.max(maxTokens, budget + 600) : maxTokens;

  function url() {
    if (/\/chat\/completions$/.test(base) || /\/messages$/.test(base)) return base;
    if (isAnthropic) return /\/v1$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
    return /\/v1$/.test(base) ? `${base}/chat/completions` : `${base}/chat/completions`;
  }

  async function call({ system, images, text, extraText }) {
    const t0 = Date.now();
    let body;
    if (isAnthropic) {
      const content = [{ type: 'text', text }];
      for (const img of images) {
        content.push({ type: 'text', text: img.label });
        content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.data } });
      }
      if (extraText) content.push({ type: 'text', text: extraText });
      body = {
        model,
        max_tokens: cap,
        system,
        messages: [{ role: 'user', content }],
        ...(wantThinking ? { thinking: { type: 'enabled', budget_tokens: budget } } : { thinking: { type: 'disabled' } }),
      };
    } else {
      const content = [{ type: 'text', text }];
      for (const img of images) {
        content.push({ type: 'text', text: img.label });
        content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img.data}` } });
      }
      if (extraText) content.push({ type: 'text', text: extraText });
      body = {
        model,
        max_tokens: cap,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content },
        ],
        ...(wantThinking ? { reasoning_effort: 'medium' } : {}),
      };
    }
    const res = await fetch(url(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(isAnthropic ? { 'anthropic-version': '2023-06-01' } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`model ${res.status}: ${raw.slice(0, 300)}`);
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`model returned non-JSON: ${raw.slice(0, 200)}`);
    }
    const text2 = isAnthropic
      ? (json.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim()
      : (json.choices?.[0]?.message?.content ?? '');
    const trace = isAnthropic
      ? (json.content || []).filter((c) => c.type === 'thinking').map((c) => c.thinking).join('\n').trim()
      : (json.choices?.[0]?.message?.reasoning_content || json.choices?.[0]?.message?.reasoning || '');
    return { text: text2, thinking: trace, ms: Date.now() - t0, usage: json.usage || json.usage_metadata || null };
  }

  return { call, name: model, endpoint: url(), api: isAnthropic ? 'anthropic' : 'openai' };
}

export function parseAction(text) {
  if (!text) return null;
  let s = String(text).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b < 0) return null;
  try {
    const o = JSON.parse(s.slice(a, b + 1));
    if (!o.action || !o.action.type) return null;
    return o;
  } catch {
    return null;
  }
}
