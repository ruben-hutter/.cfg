# Auto router (`router/auto`)

A virtual model that picks a physical model for each request across z.ai,
FHNW CyberSec and SwissAI — and keeps working when one of them is down.

Select `router/auto` in `/model`, or start with `pi --model router/auto`. The
router has its own provider namespace — `router` has no physical models, so
`router/auto` is always listed, and the footer's `(router) auto → …` clearly
names the router, not the provider that answered.

## What you see

| Where | What |
|---|---|
| Footer | `(router) auto • high → glm-5.3 • high` (pi's own), plus `auto: swissai down (connect timeout) · /route` while a provider is paused |
| Transcript | `[auto] …` cards when a provider goes down or is still down, when it answers again, when a retry is rerouted, and when a turn dies — saying why |
| Toast | `Turn failed: … — /route` when a run ends in an error |
| Desktop | a `notify-send` alert for a rejected key or an exhausted quota (at most hourly per provider) |
| `/route` | the routing table with live health, the judges, the last decision and the last run — and a menu: retry the failed turn on a model you pick, re-check a provider, avoid a provider for this session, switch model |

## How a failure is handled

1. Every failed request is classified from its message: `auth`, `quota`,
   `unreachable` (connect timeout, DNS), `overloaded` (429, 5xx, read
   timeout), `gone` (404, "No provider found"), `overflow` (context), or
   `request` (the request's own fault).
2. The breaker pauses the **provider** for `auth`, `quota`, `unreachable`
   and gateway errors, or just the **model** for 429, 500 and `gone`.
   Pauses: 15 min for `auth`/`quota`, 10 min for `gone`, otherwise 30 s,
   doubling with every failure since the provider last answered (cap 10 min,
   5 min for `overloaded`) — so a flapping host is asked less and less often,
   and only an answer starts the series over. The first answer after an
   outage is announced ("swissai is back").
3. pi retries a transient failure up to 3 times. Each retry is routed to the
   **next healthy candidate of the same tier**, so a dead provider costs one
   timeout instead of the turn. A context overflow retries on the largest
   window instead.
4. If the turn still dies, the card says what happened — including "several
   providers unreachable at once: probably your network" — and `/route`
   offers the retry.

Tool follow-ups stay on the model that is answering (prompt cache) while its
provider is healthy. Cybersecurity keywords and prompts up to 160 characters
skip the judge; everything else is sorted by the first healthy classifier —
`openrouter/perplexity/pplx-decider-v1.3:free`, then
`openrouter/nvidia/nemotron-3.5-decision-8b:free`, then `fhnw-cybersec/d3-ultra` —
into SIMPLE, COMPLEX, CODE or CODE_REASONING. Judges must be listed at no
charge: one with a price, or an unknown price, is never asked and shows as
such in `/route`. Measured on 2026-12-17 on 16 labelled prompts: the
OpenRouter deciders answered in about 0.2 s, d3-ultra in about 7 s, and
pplx-decider-v1.3 sent every prompt to the same model as d3-ultra did. `/route`
shows which judge sorted the last turn and how long it took. A judge that
fails, is rate-limited, or misses the 8 s deadline is paused for 30 s and the
next one answers. (OpenRouter's free models are rate-limited by OpenRouter's
policy, which this router does not verify; hitting the limit only costs the
fallback's latency.)

## Layout

| File | Holds |
|---|---|
| `table.ts` | the routing table: tier → ordered candidates. **Change model preferences here.** Candidates may match by exact id, prefix or suffix, because FHNW and SwissAI rotate their deployments. |
| `health.ts` | failure classification and the circuit breaker (pauses, backoff). **Change cooldowns here.** |
| `notices.ts` | every sentence the router shows: cards, the toast, the `/route` table |
| `policy.ts` | the pure decision: `decide(request, {catalog, health, judge})` → model. No pi imports at runtime. |
| `judge.ts` | the classifier call. **Change judge models and the 8 s timeout here.** |
| `index.ts` | pi wiring: the virtual model, events, cards, footer, `/route` |
| `auto-router.test.ts` | unit tests for all of the above except the wiring — including the SwissAI outage and flapping of 2026-12-17 |

## Verify

```sh
extensions/auto-router/check.sh      # types against the installed pi + unit tests
```

`/route` prints the table with the live catalog; a slot showing `(gone)` names
a model that no longer exists and falls through to the next candidate.
