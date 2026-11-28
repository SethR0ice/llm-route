# llm-route

![CI](https://github.com/SethR0ice/llm-route/actions/workflows/ci.yml/badge.svg)

[![npm](https://img.shields.io/npm/v/llm-route)](https://www.npmjs.com/package/llm-route) ![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

```sh
npm i llm-route
```

Ask for an answer, not a model. `llm-route` picks which LLM to call from live provider health, falls through to the next one when a call fails, and keeps spending and privacy rules in one config object instead of in every app.

```js
const r = await router.ask('Summarise this call: ...', { app: 'call-notes', json: true });
// { ok: true, json: {...}, text, model: 'groq-llama', provider: 'groq', tried: [{ model, error }, ...] }
```

Zero dependencies. Node 18+.

## Why it exists

This is the generic core of the router behind about a dozen apps on one small server (bots, batch jobs, dashboards) that run mostly on free LLM tiers. Free tiers fail constantly: rate limits, providers that quietly start requiring payment, models retired without notice.

The trigger was one app that **pinned two models from one provider**. When that provider became payment-gated, every call from the app returned zero tokens and failed silently, while other code on the same box already knew the provider was dead. The fix was to stop letting apps name models at all.

Over the last 7 days in production it handled **45,365 calls from 14 apps; 96.3% got an answer.** Only **46.6%** were answered by the first model tried, so without fallback more than half of all calls would have needed a retry by hand or failed. The registry behind it has 76 models across 18 providers.

## Try it in one line

```bash
export GROQ_API_KEY=...            # or OPENROUTER_API_KEY (both have free tiers), or just run Ollama
npx llm-route "Name three uses for SQLite"
npx llm-route --json 'Return only JSON: {"names":[three cat names]}'
npx llm-route --list               # the models it found
```

The command names no models. It asks each provider which models it serves today and skips speech and safety-classifier models. While this README was being written, Groq and OpenRouter had both retired the models our own example named, and the command still answered.

## Run it

```bash
npm test                         # 17 tests, no network
GROQ_API_KEY=... node examples/ask.js "Name three uses for SQLite"
```

`examples/ask.js` wires the router to Groq, OpenRouter and a local Ollama through the included OpenAI-compatible caller; set any one of their keys (or run Ollama) and it works. You can also pass your own `call(modelId, prompt, opts)` for any other API.

```js
const { createRouter, createHealth, openaiCompatible } = require('llm-route');
const providers = { groq: { baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' } /* , ... */ };
const models = { 'groq-llama': { provider: 'groq', model: '...' } /* , ... */ };
const health = createHealth();
const router = createRouter({
  models,
  call: openaiCompatible({ providers, models, health }),
  health,
  config: {
    max_attempts: 4,
    exclude_providers: { paid_one: 'bills per call' },
    exclude_models: { old_model: 'retired by provider' },
    public_only_providers: { anon_gateway: 'no key, anonymous' },
  },
});
```

## The interesting part: rules that each came from a production failure

Every rule below is in `src/router.js`; most are pinned by tests in `test/router.test.js`.

- **Health reorders, it never empties.** Health is pooled across every app on the box. Once, filtering on that pooled health emptied the ranked list, and the next call failed without trying a single model. Now providers sort into tiers (healthy, unhealthy by error rate, throttled) and only dead or spending-excluded providers are dropped.
- **Round-robin across providers.** Candidates go provider A's first model, B's first, C's first, then A's second, so one bad provider cannot use up the whole attempt budget.
- **The attempt cap is never lower than the number of live providers.** With a cap of 7, the healthiest provider once sat at position 51 in the candidate list and was never reached.
- **JSON callers get non-thinking models first, per provider, but thinking models are not dropped.** Hidden reasoning can use up the token budget before the JSON appears, so those go later rather than nowhere.
- **JSON is validated, not trusted.** A reply with no parseable object counts as a failure and the next model is tried.
- **Stalled models go to the back.** When a caller sets `modelTimeoutMs` (a per-model time limit), a model that stalls past it, or fails in any other way, is moved behind the others for 10 minutes. A stall is not a provider error, so without this every call would try the same stalled model first and lose its whole time budget.
- **Models resting after their own 429 go last**, retired models are removed before they cost an attempt, and **private prompts never reach anonymous providers** (only prompts marked `privacy: 'public'` do).
- **`chain()`** returns exactly the list `ask()` would try, for callers that run their own validation loop, so a loop cannot walk the whole registry.

## How it compares

- **LiteLLM Router** (Python) has fallbacks, retries and per-deployment cooldowns (`allowed_fails`, `cooldown_time`), and is usually run as a proxy server. llm-route is a small in-process Node library with nothing to deploy.
- **OpenRouter** can fall back across a `models` list, as a hosted service you pay through. llm-route calls providers directly with your own keys, including free tiers and a local Ollama.
- **Portkey** gateway takes fallback and load-balancing configs. Same trade as LiteLLM: more features, one more service to run.

What llm-route does that the others don't do by default: private prompts never reach anonymous providers, JSON callers try non-thinking models first without dropping thinking models, and health is shared by every app on the machine.

## Files

| File | What |
|---|---|
| `src/router.js` | Ranking, candidate order, attempt loop, `ask()` and `chain()` |
| `src/health.js` | In-memory provider health: error rate window, 429 throttling, payment-gated detection |
| `src/openai-compatible.js` | A `call()` for any OpenAI-compatible chat endpoint; keys from environment variables |
| `bin/llm-route.js` | The `npx llm-route` command: finds today's models per provider, then asks |
| `examples/ask.js` | Wiring the router by hand with your own model table |

The production version has extra fallbacks that depend on private infrastructure; they are not included.

## Stack

Node.js, no dependencies, `node:test`.

## License

MIT
