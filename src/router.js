'use strict';
// llm-route: apps ask for an answer, never for a model.
//
//   const router = createRouter({ models, call, health, config });
//   const r = await router.ask(prompt, { app: 'notes', json: true });
//   // -> { ok, text, json, model, provider, tried }
//
// The model list comes from a registry plus live health, and policy (which providers
// cost money, which models are retired, which providers may only see public prompts)
// lives in config, not in app code. Each rule below exists because the simpler
// version failed in production; the README tells those stories.

const DEFAULTS = {
  max_attempts: 4,          // attempts per ask(), but never fewer than the number of live providers
  exclude_providers: {},    // { provider: reason }  never tried (e.g. bills per call)
  exclude_models: {},       // { modelId: reason }   retired models
  public_only_providers: {} // { provider: reason }  only see prompts marked privacy: 'public'
};

const NO_HEALTH = {
  isDead: () => false,             // provider is gone or payment-gated: never try
  isThrottled: () => false,        // recently rate limited: try last
  health: () => null,              // { healthy, errorRate, reason }
  calls: () => 0,                  // call count, used as a tie breaker
  coolingModels: () => new Set(),  // model ids resting after their own rate limit
};

function firstJson(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/**
 * @param {object} o
 * @param {Record<string,{provider:string, thinking?:boolean}>} o.models  registry, in preference order
 * @param {(id:string, prompt:string, opts:object) => Promise<{text:string, tokens?:number}>} o.call
 * @param {object} [o.health]   see NO_HEALTH for the shape; every method optional
 * @param {object|() => object} [o.config]  policy, or a function that returns it (re-read per call)
 * @param {(entry:object) => void} [o.onCall]  one record per ask(), for usage logs
 */
function createRouter({ models, call, health = {}, config = {}, onCall = null, now = Date.now } = {}) {
  if (!models || !call) throw new Error('createRouter needs { models, call }');
  const h = Object.assign({}, NO_HEALTH, health);
  const cfg = () => Object.assign({}, DEFAULTS, typeof config === 'function' ? config() : config);
  const providerOf = (id) => models[id].provider;

  // Providers ranked by live health, best first. Health REORDERS, it never empties the list:
  // healthy first, then unhealthy by error rate, then throttled. Only spending-excluded and
  // dead providers are dropped. Unknown providers sit at error rate 0.5, so a new one gets
  // tried without outranking proven ones.
  function rankedProviders() {
    const c = cfg();
    const out = [];
    for (const p of new Set(Object.values(models).map((m) => m.provider))) {
      if (c.exclude_providers[p] || h.isDead(p)) continue;
      const st = h.health(p) || {};
      if (st.reason === 'payment-gated') continue;
      const healthy = st.healthy !== false;
      const err = typeof st.errorRate === 'number' && st.reason !== 'insufficient-sample' ? st.errorRate : 0.5;
      const tier = h.isThrottled(p) ? 2 : healthy ? 0 : 1;
      out.push({ provider: p, tier, errorRate: err, calls: h.calls(p) || 0 });
    }
    return out.sort((a, b) => a.tier - b.tier || a.errorRate - b.errorRate || b.calls - a.calls);
  }

  // Round-robin across ranked providers so one bad provider cannot eat every attempt.
  // JSON callers get each provider's non-thinking models before its thinking ones
  // (hidden reasoning can use the token budget before the JSON), but thinking models
  // are still offered: a thinking answer beats no answer.
  function candidates({ json = false, ranked = rankedProviders() } = {}) {
    const retired = cfg().exclude_models;
    const byProv = {};
    const passes = json ? [false, true] : [false];
    for (const think of passes) {
      for (const [id, m] of Object.entries(models)) {
        if (retired[id] || !!m.thinking !== think) continue;
        (byProv[m.provider] = byProv[m.provider] || []).push(id);
      }
    }
    const order = ranked.filter((r) => byProv[r.provider]);
    const out = [];
    for (let round = 0; ; round++) {
      let added = false;
      for (const r of order) {
        const id = byProv[r.provider][round];
        if (id) { out.push(id); added = true; }
      }
      if (!added) break;
    }
    return out;
  }

  // Prompts not marked public never reach anonymous/keyless providers.
  function publicOnly(list, privacy) {
    const po = cfg().public_only_providers;
    return privacy === 'public' ? list : list.filter((id) => !po[providerOf(id)]);
  }

  // A model resting after its own rate limit would only spend an attempt: move it back.
  function coolingLast(list) {
    const cool = h.coolingModels();
    if (!cool || !cool.size) return list;
    return list.filter((id) => !cool.has(id)).concat(list.filter((id) => cool.has(id)));
  }

  // Callers with a time limit: a model that just stalled goes to the back for 10 minutes.
  // A stall never reaches provider health, so without this every call retried it first.
  const RECENT_FAIL_MS = 10 * 60 * 1000;
  const recentFail = new Map();
  const failedLast = (list) => {
    const t = now(), failed = (id) => recentFail.get(id) > t;
    return list.filter((id) => !failed(id)).concat(list.filter(failed));
  };

  function plan(opts = {}) {
    const ranked = rankedProviders(); // one health snapshot per call, so tiers and order agree
    let list = candidates({ json: !!opts.json, ranked });
    if (opts.modelTimeoutMs) list = failedLast(list);
    list = coolingLast(publicOnly(list, opts.privacy || 'private'));
    // Always reach every live provider at least once, however low max_attempts is set.
    const provCount = new Set(list.map(providerOf)).size;
    const max = Math.max(opts.maxAttempts || cfg().max_attempts, provCount);
    return { list, max };
  }

  async function askInner(prompt, opts) {
    const { list, max } = plan(opts);
    const tried = [];
    let attempts = 0;
    for (const id of list) {
      if (attempts >= max) break;
      if (h.isDead(providerOf(id))) continue; // died earlier in this loop: no attempt spent
      attempts++;
      let r;
      try {
        const p = call(id, prompt, Object.assign({ app: opts.app }, opts.callOpts || {}));
        r = await (opts.modelTimeoutMs ? withTimeout(p, opts.modelTimeoutMs) : p);
      } catch (e) {
        if (opts.modelTimeoutMs) recentFail.set(id, now() + RECENT_FAIL_MS);
        tried.push({ model: id, error: String(e && e.message || e) });
        continue;
      }
      const text = r && typeof r.text === 'string' ? r.text : '';
      if (!text) { tried.push({ model: id, error: 'empty' }); continue; }
      if (opts.json) {
        const parsed = firstJson(text);
        if (!parsed) { tried.push({ model: id, error: 'no JSON in output' }); continue; }
        return { ok: true, text, json: parsed, model: id, provider: providerOf(id), tried };
      }
      return { ok: true, text, model: id, provider: providerOf(id), tried };
    }
    return { ok: false, tried };
  }

  async function ask(prompt, opts = {}) {
    const t0 = now();
    const r = await askInner(prompt, opts);
    if (onCall) {
      try {
        onCall({ app: opts.app || 'unknown', ok: r.ok, model: r.model || null, provider: r.provider || null,
          attempts: r.tried.length, ms: now() - t0, tried: r.tried.map((t) => t.model) });
      } catch { /* logging must never break a call */ }
    }
    return r;
  }

  // For callers that run their own validation loop: exactly the models ask() would try,
  // in the same order and with the same cap, so a loop cannot walk the whole registry.
  function chain(opts = {}) {
    const { list, max } = plan(opts);
    return list.slice(0, max);
  }

  return { ask, chain, candidates, rankedProviders };
}

function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`TIMEOUT after ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

module.exports = { createRouter, firstJson };
