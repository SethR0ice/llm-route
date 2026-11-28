'use strict';
// node examples/ask.js "What is a good name for a cat?"
// Needs at least one key from the providers below in your environment
// (GROQ_API_KEY, OPENROUTER_API_KEY), or a local Ollama on port 11434.
// Model names change often (checked 2026-11-23): edit MODELS, or use `npx llm-route`, which finds them itself.
const { createRouter, createHealth, openaiCompatible } = require('..');

const providers = {
  groq: { baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' },
  ollama: { baseUrl: 'http://localhost:11434/v1' }, // no key
};
const MODELS = {
  'groq-oss': { provider: 'groq', model: 'openai/gpt-oss-20b' },
  'openrouter-free': { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' },
  'ollama-local': { provider: 'ollama', model: 'llama3.1' },
};

const health = createHealth();
const call = openaiCompatible({ providers, models: MODELS, health, timeoutMs: 30_000 });
const router = createRouter({
  models: MODELS,
  call,
  health,
  config: { max_attempts: 3 },
  onCall: (e) => console.error('[route]', JSON.stringify(e)),
});

router.ask(process.argv[2] || 'Say hello in five words.', { app: 'example' }).then((r) => {
  console.log(r.ok ? `${r.model}: ${r.text}` : `no model answered: ${JSON.stringify(r.tried)}`);
});
