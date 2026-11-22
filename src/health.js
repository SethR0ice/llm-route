'use strict';
// In-memory provider health, shaped for createRouter({ health }).
// Feed it every result with record(); the router reads it on each ask().

function createHealth({ window = 50, minSample = 5, unhealthyAbove = 0.5, throttleMs = 60_000, now = Date.now } = {}) {
  const prov = new Map();   // provider -> { results: [bool], calls, throttledUntil, dead }
  const cooling = new Map(); // modelId -> until
  const get = (p) => {
    if (!prov.has(p)) prov.set(p, { results: [], calls: 0, throttledUntil: 0, dead: null });
    return prov.get(p);
  };

  // kind: 'ok' | 'limit' (429) | 'payment' (402 / billing) | 'error'
  function record(provider, modelId, kind) {
    const s = get(provider);
    s.calls++;
    s.results.push(kind === 'ok');
    if (s.results.length > window) s.results.shift();
    if (kind === 'limit') {
      s.throttledUntil = now() + throttleMs;
      if (modelId) cooling.set(modelId, now() + throttleMs);
    }
    if (kind === 'payment') s.dead = 'payment-gated';
  }

  function health(p) {
    const s = prov.get(p);
    if (!s) return null;
    if (s.dead) return { healthy: false, reason: s.dead };
    if (s.results.length < minSample) return { healthy: true, reason: 'insufficient-sample' };
    const errorRate = s.results.filter((ok) => !ok).length / s.results.length;
    return { healthy: errorRate <= unhealthyAbove, errorRate };
  }

  return {
    record,
    health,
    isDead: (p) => !!(prov.get(p) && prov.get(p).dead),
    isThrottled: (p) => !!(prov.get(p) && prov.get(p).throttledUntil > now()),
    calls: (p) => (prov.get(p) ? prov.get(p).calls : 0),
    coolingModels: () => new Set([...cooling].filter(([, until]) => until > now()).map(([id]) => id)),
  };
}

// Map an HTTP status / error message to a record() kind.
function failKind(err) {
  const t = String((err && (err.status || err.message)) || err || '');
  if (/\b402\b|payment|billing|insufficient.?(credit|balance)/i.test(t)) return 'payment';
  if (/\b429\b|rate.?limit|too many|quota/i.test(t)) return 'limit';
  return 'error';
}

module.exports = { createHealth, failKind };
