'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'bin', 'llm-route.js');
const bare = { PATH: process.env.PATH, OLLAMA_URL: 'http://127.0.0.1:9' }; // no keys, nothing listening

test('cli explains what to set when no provider is available', () => {
  const r = spawnSync(process.execPath, [CLI, 'hello'], { env: bare, encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /GROQ_API_KEY/);
});

test('cli --list uses LLM_ROUTE_MODELS when set and needs no network', () => {
  const models = JSON.stringify({ 'groq:x': { provider: 'groq', model: 'x' } });
  const r = spawnSync(process.execPath, [CLI, '--list'], { env: Object.assign({ LLM_ROUTE_MODELS: models }, bare), encoding: 'utf8' });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /groq:x/);
});

test('discover skips speech and guard models', async () => {
  const { discover } = require(CLI);
  const real = global.fetch;
  global.fetch = async (url) => ({ ok: /groq/.test(url), json: async () => ({ data: [
    { id: 'whisper-large-v3' }, { id: 'meta-llama/llama-prompt-guard-2-86m' }, { id: 'openai/gpt-oss-20b' }] }) });
  try {
    const m = await discover({ GROQ_API_KEY: 'x' });
    assert.deepStrictEqual(Object.keys(m), ['groq:openai/gpt-oss-20b']);
  } finally { global.fetch = real; }
});
