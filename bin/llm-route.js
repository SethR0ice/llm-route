#!/usr/bin/env node
'use strict';
// npx llm-route "What is a good name for a cat?"     answer from the first healthy model
// npx llm-route --json "Three cat names as {names:[]}"  answer must parse as JSON or the next model is tried
// npx llm-route --list                                 show the models it found
// Uses whichever of GROQ_API_KEY, OPENROUTER_API_KEY or a local Ollama (OLLAMA_URL, default
// http://localhost:11434) is available, and asks each one which models it serves today instead of
// naming models here (names go stale). To pin your own: LLM_ROUTE_MODELS='{"id":{"provider":"groq","model":"..."}}'.
const { createRouter, createHealth, openaiCompatible } = require('..');

const PROVIDERS = {
  groq: { baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' },
  ollama: { baseUrl: (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '') + '/v1' },
};
// Not chat models: speech, guard/safety classifiers, embeddings.
const NOT_CHAT = /whisper|guard|orpheus|tts|embed|safeguard|vision|-vl|omni|allam/i;

async function getJson(url, headers) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// Ask each provider which models it serves right now, so a retired model is never tried.
// Returns { id: { provider, model } }, at most `per` models per provider.
async function discover(env = process.env, per = 3) {
  const out = {};
  const take = (provider, ids) => ids.filter((id) => !NOT_CHAT.test(id)).slice(0, per)
    .forEach((model) => { out[`${provider}:${model}`] = { provider, model }; });
  const groqKey = env.GROQ_API_KEY;
  if (groqKey) {
    const j = await getJson(PROVIDERS.groq.baseUrl + '/models', { Authorization: `Bearer ${groqKey}` });
    if (j && j.data) take('groq', j.data.filter((m) => m.active !== false).map((m) => m.id).sort().reverse());
  }
  if (env.OPENROUTER_API_KEY) {
    const j = await getJson(PROVIDERS.openrouter.baseUrl + '/models');
    if (j && j.data) take('openrouter', j.data.map((m) => m.id).filter((id) => id.endsWith(':free')));
  }
  const tags = await getJson(PROVIDERS.ollama.baseUrl.replace(/\/v1$/, '') + '/api/tags');
  if (tags && tags.models) take('ollama', tags.models.map((m) => m.name));
  return out;
}

async function main(argv) {
  const json = argv.includes('--json');
  const list = argv.includes('--list');
  const prompt = argv.filter((a) => !a.startsWith('--')).join(' ');
  const live = process.env.LLM_ROUTE_MODELS ? JSON.parse(process.env.LLM_ROUTE_MODELS) : await discover();
  if (list) {
    for (const id of Object.keys(live)) console.log(id);
    if (!Object.keys(live).length) console.log('(none: set GROQ_API_KEY or OPENROUTER_API_KEY, or start Ollama)');
    return 0;
  }
  if (!Object.keys(live).length) {
    console.error('No provider available. Set GROQ_API_KEY or OPENROUTER_API_KEY (both have free tiers), or start Ollama.');
    return 2;
  }
  if (!prompt) { console.error('Usage: llm-route [--json] "your question"'); return 2; }
  const health = createHealth();
  const router = createRouter({ models: live, call: openaiCompatible({ providers: PROVIDERS, models: live, health, timeoutMs: 30_000 }), health });
  const r = await router.ask(prompt, { app: 'cli', json });
  if (!r.ok) {
    console.error('No model answered:');
    for (const t of r.tried || []) console.error(`  ${t.model}: ${t.error}`);
    return 1;
  }
  console.log(json ? JSON.stringify(r.json, null, 2) : r.text);
  console.error(`(answered by ${r.model}${r.tried && r.tried.length ? ` after ${r.tried.length} failed` : ''})`);
  return 0;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
module.exports = { main, discover };
