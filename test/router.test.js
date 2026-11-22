'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter, createHealth, openaiCompatible } = require('..');

// Three providers, two models each; b has a thinking model.
const MODELS = {
  a1: { provider: 'a' }, a2: { provider: 'a' },
  b1: { provider: 'b' }, b2: { provider: 'b', thinking: true },
  c1: { provider: 'c' }, c2: { provider: 'c' },
};

// call() that answers from a script: { modelId: 'text' | Error }
function scripted(answers, log = []) {
  return async (id) => {
    log.push(id);
    const a = answers[id];
    if (a instanceof Error) throw a;
    return { text: a == null ? '' : a, tokens: 5 };
  };
}

test('round-robins across providers so one bad provider cannot eat every attempt', () => {
  const r = createRouter({ models: MODELS, call: scripted({}) });
  assert.deepEqual(r.candidates().slice(0, 3).map((id) => MODELS[id].provider), ['a', 'b', 'c']);
});

test('health reorders the list but never empties it', () => {
  const health = { health: () => ({ healthy: false, errorRate: 0.9 }), isThrottled: () => true };
  const r = createRouter({ models: MODELS, call: scripted({}), health });
  assert.equal(r.candidates().length, 5); // b2 (thinking) only offered to JSON callers
  assert.equal(r.candidates({ json: true }).length, 6);
});

test('unhealthy provider moves behind healthy ones', () => {
  const health = { health: (p) => (p === 'a' ? { healthy: false, errorRate: 0.8 } : { healthy: true, errorRate: 0.1 }) };
  const r = createRouter({ models: MODELS, call: scripted({}), health });
  assert.equal(r.rankedProviders().at(-1).provider, 'a');
});

test('dead, payment-gated and spending-excluded providers are never tried', () => {
  const health = { isDead: (p) => p === 'a', health: (p) => (p === 'b' ? { healthy: false, reason: 'payment-gated' } : null) };
  const r = createRouter({ models: MODELS, call: scripted({}), health, config: { exclude_providers: { c: 'bills per call' } } });
  assert.deepEqual(r.candidates(), []);
});

test('falls through failures to the first good answer and reports what it tried', async () => {
  const log = [];
  const r = createRouter({ models: MODELS, call: scripted({ a1: new Error('HTTP 500'), b1: '', c1: 'hello' }, log) });
  const out = await r.ask('hi');
  assert.equal(out.ok, true);
  assert.equal(out.model, 'c1');
  assert.deepEqual(out.tried.map((t) => t.model), ['a1', 'b1']);
});

test('JSON callers skip answers with no JSON and get the parsed object', async () => {
  const r = createRouter({ models: MODELS, call: scripted({ a1: 'Sure! Here you go.', b1: 'x {"n": 2} y' }) });
  const out = await r.ask('give json', { json: true });
  assert.deepEqual(out.json, { n: 2 });
  assert.equal(out.model, 'b1');
});

test('JSON callers try each provider non-thinking first, thinking models still reachable', () => {
  const r = createRouter({ models: MODELS, call: scripted({}) });
  const list = r.candidates({ json: true });
  assert.ok(list.indexOf('b2') > list.indexOf('b1'));
  assert.ok(list.indexOf('b2') < list.length); // present, not dropped
});

test('attempt cap is never lower than the number of live providers', async () => {
  const log = [];
  const r = createRouter({ models: MODELS, call: scripted({ c1: 'ok' }, log), config: { max_attempts: 1 } });
  const out = await r.ask('hi');
  assert.equal(out.ok, true); // reached provider c despite max_attempts: 1
  assert.equal(log.length, 3);
});

test('retired models are dropped before they cost an attempt', () => {
  const r = createRouter({ models: MODELS, call: scripted({}), config: { exclude_models: { a1: 'retired' } } });
  assert.ok(!r.candidates().includes('a1'));
});

test('private prompts never reach public-only providers', () => {
  const r = createRouter({ models: MODELS, call: scripted({}), config: { public_only_providers: { c: 'no key, anonymous' } } });
  assert.ok(!r.chain().some((id) => id.startsWith('c')));
  assert.ok(r.chain({ privacy: 'public' }).some((id) => id.startsWith('c')));
});

test('a model that stalls past modelTimeoutMs goes to the back for later calls', async () => {
  let t = 0;
  const slow = () => new Promise(() => {}); // never resolves
  const call = async (id) => (id === 'a1' ? slow() : { text: 'ok', tokens: 1 });
  const r = createRouter({ models: MODELS, call, now: () => t });
  const first = await r.ask('hi', { modelTimeoutMs: 20 });
  assert.equal(first.tried[0].model, 'a1');
  assert.equal(first.model, 'b1');
  const second = await r.ask('hi', { modelTimeoutMs: 20 });
  assert.equal(second.model, 'b1');
  assert.equal(second.tried.length, 0); // a1 was moved behind the healthy models
});

test('createHealth: 429 throttles and cools the model; 402 marks the provider dead', () => {
  let t = 1000;
  const h = createHealth({ now: () => t, throttleMs: 100 });
  h.record('a', 'a1', 'limit');
  assert.equal(h.isThrottled('a'), true);
  assert.ok(h.coolingModels().has('a1'));
  t += 200;
  assert.equal(h.isThrottled('a'), false);
  h.record('b', 'b1', 'payment');
  assert.equal(h.isDead('b'), true);
});

test('router + health: a provider that keeps failing sinks to the bottom', async () => {
  const health = createHealth({ minSample: 3 });
  const call = async (id) => {
    const p = MODELS[id].provider;
    if (p === 'a') { health.record('a', id, 'error'); throw new Error('HTTP 500'); }
    health.record(p, id, 'ok');
    return { text: 'ok', tokens: 1 };
  };
  const r = createRouter({ models: MODELS, call, health });
  for (let i = 0; i < 4; i++) await r.ask('hi');
  assert.equal(r.rankedProviders().at(-1).provider, 'a');
  const out = await r.ask('hi');
  assert.equal(out.tried.length, 0); // healthy provider answered first
});

test('openaiCompatible sends a chat request and records health', async () => {
  process.env.TEST_KEY_FOR_ROUTER = 'k';
  const health = createHealth();
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, body: JSON.parse(init.body), auth: init.headers.Authorization };
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'hi' } }], usage: { completion_tokens: 1 } }) }; };
  const call = openaiCompatible({
    providers: { p: { baseUrl: 'https://example.invalid/v1/', keyEnv: 'TEST_KEY_FOR_ROUTER' } },
    models: { m: { provider: 'p', model: 'some-model' } }, health, fetchImpl,
  });
  const r = await call('m', 'hello');
  assert.equal(r.text, 'hi');
  assert.equal(seen.url, 'https://example.invalid/v1/chat/completions');
  assert.equal(seen.body.messages[0].content, 'hello');
  assert.equal(seen.auth, 'Bearer k');
  assert.equal(health.calls('p'), 1);
});
