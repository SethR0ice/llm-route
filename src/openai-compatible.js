'use strict';
// A call() for any OpenAI-compatible chat endpoint (Groq, OpenRouter, Together, a local
// llama.cpp or Ollama server, ...). Keys come from environment variables named in the
// provider table, never from code.
//
//   const call = openaiCompatible({
//     providers: { groq: { baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' } },
//     models: { 'groq-small': { provider: 'groq', model: '<model name>' } },
//     health,                                  // optional createHealth() instance
//   });

const { failKind } = require('./health.js');

function openaiCompatible({ providers, models, health = null, timeoutMs = 90_000, fetchImpl = globalThis.fetch }) {
  return async function call(id, prompt, opts = {}) {
    const m = models[id];
    const p = m && providers[m.provider];
    if (!p) throw new Error(`unknown model ${id}`);
    const key = p.keyEnv ? process.env[p.keyEnv] : null;
    if (p.keyEnv && !key) throw new Error(`${p.keyEnv} is not set`);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${p.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        signal: ctl.signal,
        headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { Authorization: `Bearer ${key}` } : {}),
        body: JSON.stringify({
          model: m.model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: opts.maxTokens || m.maxTokens || 1024,
        }),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const body = await res.json();
      const text = body && body.choices && body.choices[0] && body.choices[0].message ? body.choices[0].message.content || '' : '';
      if (health) health.record(m.provider, id, text ? 'ok' : 'error');
      return { text, tokens: (body.usage && body.usage.completion_tokens) || 0 };
    } catch (e) {
      if (health) health.record(m.provider, id, failKind(e));
      throw e;
    } finally {
      clearTimeout(t);
    }
  };
}

module.exports = { openaiCompatible };
