// Tests for the pure half of the auto-router: health, table and policy.
// Run with: node --test extensions/auto-router/*.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { ROUTING_PROVIDERS } from "./table.ts";
import { CircuitBreaker, classifyFailure } from "./health.ts";
import type { Verdict } from "./judge.ts";
import { NoRoute, RETRY_PREFIX, decide, type RouterState } from "./policy.ts";
import { JUDGES, createJudge, isFree } from "./judge.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { statusLines, summarizeRun } from "./notices.ts";
import { Catalog, TIERS, missing, type Candidate, type Tier } from "./table.ts";

const ZAI = "zai";
const SWISSAI = "swissai";
const FHNW = "fhnw-cybersec";
const ROUTER = "router";

const chat = (provider: string, id: string) => ({ provider, id, api: "openai-completions", name: id, type: "chat" }) as unknown as Model<Api>;

const FLASH = chat(ZAI, "glm-5.3-flash");
const BIG = chat(ZAI, "glm-5.3");
const VISION = chat(ZAI, "glm-5.4");
const KIMI = chat(SWISSAI, "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro");
const KIMI_MX = chat(SWISSAI, "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro-mxfp4");
const DEEPSEEK = chat(SWISSAI, "RCP-AIaaS/deepseek-ai/DeepSeek-V4.1-Flash-1214");
const DEEPSEEK_ALT = chat(SWISSAI, "CSCS-Inference/deepseek-ai/DeepSeek-V4.1-Flash-1214");
const FHNW_DEEPSEEK = chat(FHNW, "deepseek-v4.1-flash-1214");
const NANO = chat(FHNW, "nemochonk-nano-95b-a7b-uncensored");
const classifier = (provider: string, id: string) => ({ ...chat(provider, id), type: "classifier" }) as unknown as Model<Api>;
const D3 = classifier(FHNW, "d3-ultra");
const PPLX = classifier("openrouter", "perplexity/pplx-decider-v1.3:free");
const NEMOTRON = classifier("openrouter", "nvidia/nemotron-3.5-decision-8b:free");

// The error messages below are real: they come from the session logs.
const CONNECT_TIMEOUT =
    "Request timed out.: Connect Timeout Error (attempted address: api.swissai.svc.cscs.ch:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)";

/** `verdict: null` makes every judge stay silent. */
function world(verdict: Verdict | null = { category: "CODE", reasoningHeavy: false }) {
    const clock = { t: 1_000_000 };
    const health = new CircuitBreaker(() => clock.t);
    const catalog = Catalog.of([FLASH, BIG, VISION, KIMI, KIMI_MX, DEEPSEEK, DEEPSEEK_ALT, FHNW_DEEPSEEK, NANO, D3, PPLX, NEMOTRON]);
    const judged: string[] = [];
    const deps = {
        catalog,
        health,
        judge: async (prompt: string) => {
            judged.push(prompt);
            return verdict ? { verdict, judge: { provider: FHNW, id: "d3-ultra" }, ms: 5 } : undefined; // a null verdict: no judge answers
        },
    };
    return { deps, health, catalog, judged, advance: (ms: number) => void (clock.t += ms) };
}

function request(
    reason: ModelRouteRequest<RouterState>["reason"],
    extra: Partial<ModelRouteRequest<RouterState>> = {},
    content: unknown = "p".repeat(200),
) {
    const messages = [{ role: "user", content, timestamp: 1 }] as unknown as ModelRouteRequest<RouterState>["messages"];
    return { model: chat(ROUTER, "auto"), thinkingLevel: "high", reason, messages, ...extra } as ModelRouteRequest<RouterState>;
}

const failed = (model: Model<Api>, errorMessage: string) => ({
    model,
    thinkingLevel: "high" as const,
    message: { role: "assistant", content: [], stopReason: "error", errorMessage } as unknown as AssistantMessage,
});

const name = (model: Model<Api> | undefined) => (model ? `${model.provider}/${model.id.split("/").pop()}` : "undefined");

// --- The scenarios that hurt -----------------------------------------------------------------------------

test("a retry after SwissAI became unreachable fails over to z.ai, not to another SwissAI model", async () => {
    const w = world();
    const first = await decide(request("user"), w.deps);
    assert.equal(name(first.model), "swissai/DeepSeek-V4.1-Flash-1214");
    assert.equal(first.state?.tier, "CODE");
    assert.equal(first.state?.judgedBy, "fhnw-cybersec/d3-ultra"); // which classifier sorted it, for /route

    // What message_end does when the request times out.
    w.health.recordFailure(DEEPSEEK, classifyFailure(CONNECT_TIMEOUT));
    const retry = await decide(request("retry", { failed: failed(DEEPSEEK, CONNECT_TIMEOUT), state: first.state }), w.deps);

    assert.equal(name(retry.model), "zai/glm-5.3");
    assert.equal(retry.state?.tier, "CODE");
    assert.deepEqual(retry.state?.tried, ["swissai/RCP-AIaaS/deepseek-ai/DeepSeek-V4.1-Flash-1214"]);
});

test("the next turns of the outage go straight to z.ai, and SwissAI is tried again once its pause is over", async () => {
    const w = world({ category: "COMPLEX", reasoningHeavy: false });
    w.health.recordFailure(KIMI, classifyFailure(CONNECT_TIMEOUT));
    assert.equal(name((await decide(request("user"), w.deps)).model), "zai/glm-5.3");
    assert.equal(name((await decide(request("user"), w.deps)).model), "zai/glm-5.3");
    w.advance(30_001);
    assert.equal(name((await decide(request("user"), w.deps)).model), "swissai/Kimi-K3.1-Pro");
});

test("without a pause (the request's own fault) a retry still moves past the failed model", async () => {
    const w = world();
    const first = await decide(request("user"), w.deps);
    const retry = await decide(request("retry", { failed: failed(DEEPSEEK, "400: invalid tool schema"), state: first.state }), w.deps);
    assert.equal(name(retry.model), "swissai/DeepSeek-V4.1-Flash-1214");
    assert.notEqual(retry.model, DEEPSEEK);
    const again = await decide(request("retry", { failed: failed(retry.model, "400: invalid tool schema"), state: retry.state }), w.deps);
    assert.equal(name(again.model), "swissai/Kimi-K3.1-Pro");
});

test("a rate limit pauses one model, so the retry stays on the same provider", async () => {
    const w = world({ category: "COMPLEX", reasoningHeavy: false });
    const first = await decide(request("user"), w.deps);
    w.health.recordFailure(KIMI, classifyFailure('429: {"error":"rate limited"}'));
    const retry = await decide(request("retry", { failed: failed(KIMI, "429"), state: first.state }), w.deps);
    assert.equal(name(retry.model), "swissai/Kimi-K3.1-Pro-mxfp4");
    assert.equal(w.health.isAvailable(KIMI_MX), true);
});

test("a rejected key pauses the whole provider for 15 minutes", async () => {
    const w = world({ category: "COMPLEX", reasoningHeavy: false });
    const change = w.health.recordFailure(KIMI, classifyFailure('401: {"message":"Invalid access token","type":"authentication_error"}'));
    assert.equal(change?.type, "down");
    assert.equal(name((await decide(request("user"), w.deps)).model), "zai/glm-5.3");
    w.advance(14 * 60_000);
    assert.equal(w.health.isAvailable(DEEPSEEK), false);
    w.advance(60_001);
    assert.equal(w.health.isAvailable(DEEPSEEK), true);
});

test("every failure since the last success doubles the pause up to a cap — a flapping host is asked less and less often", () => {
    const w = world();
    const breaker = w.health;
    breaker.recordFailure(BIG, classifyFailure(CONNECT_TIMEOUT)); // first: paused 30 s
    w.advance(20_000);
    assert.equal(breaker.recordFailure(BIG, classifyFailure(CONNECT_TIMEOUT)), undefined); // same cause while paused: not news, but paused 60 s
    w.advance(20_000);
    breaker.recordFailure(BIG, classifyFailure(CONNECT_TIMEOUT)); // third: paused 120 s
    w.advance(100_000);
    assert.equal(breaker.isAvailable(BIG), false);
    w.advance(20_001);
    assert.equal(breaker.isAvailable(BIG), true);
    assert.deepEqual(breaker.down(), []); // the footer asks for this after every message: it must not forget the series

    // The router only asks again once the pause is over, and the host is still
    // broken: that is the fourth failure in a row, not the first of a new series.
    breaker.recordFailure(BIG, classifyFailure(CONNECT_TIMEOUT));
    assert.equal(breaker.down()[0].streak, 4);
    w.advance(31_000);
    assert.equal(breaker.isAvailable(BIG), false); // 30 s would be the first-failure pause
    w.advance(210_000);
    assert.equal(breaker.isAvailable(BIG), true); // 240 s is the fourth

    // An answer — not an expired pause — is what starts the series over.
    assert.equal(breaker.recordSuccess(BIG)?.type, "up");
    assert.equal(breaker.recordSuccess(BIG), undefined); // and it is announced once
    breaker.recordFailure(BIG, classifyFailure(CONNECT_TIMEOUT));
    w.advance(31_000);
    assert.equal(breaker.isAvailable(BIG), true);

    for (let i = 0; i < 8; i++) {
        w.advance(1_000);
        breaker.recordFailure(BIG, classifyFailure(CONNECT_TIMEOUT));
    }
    assert.ok(breaker.down()[0].remainingMs <= 10 * 60_000, "the pause is capped at 10 min");
    assert.equal(breaker.recordSuccess(BIG)?.type, "up");
    assert.equal(breaker.isAvailable(BIG), true);
});

test("tool follow-ups stay on the model that answered while it is healthy, and leave it when its provider dies", async () => {
    const w = world({ category: "COMPLEX", reasoningHeavy: false });
    const first = await decide(request("user"), w.deps);
    const followUp = () => request("continuation", { previous: { model: first.model, thinkingLevel: "high" }, state: first.state });
    assert.equal(name((await decide(followUp(), w.deps)).model), "swissai/Kimi-K3.1-Pro");
    w.health.recordFailure(KIMI, classifyFailure(CONNECT_TIMEOUT));
    assert.equal(name((await decide(followUp(), w.deps)).model), "zai/glm-5.3");
});

test("a context overflow on retry goes to the largest window", async () => {
    const w = world();
    const first = await decide(request("user"), w.deps);
    const retry = await decide(request("retry", { failed: failed(DEEPSEEK, "maximum context length exceeded"), state: first.state }), w.deps);
    assert.equal(name(retry.model), "zai/glm-5.3");
    assert.equal(retry.state?.tier, "OVERFLOW");
});

test("when every candidate failed in this turn, a retry wraps to the best healthy one instead of giving up", async () => {
    const w = world({ category: "SIMPLE", reasoningHeavy: false });
    let state = (await decide(request("user"), w.deps)).state;
    for (const [model, next] of [
        [FLASH, NANO],
        [NANO, BIG],
        [BIG, FLASH],
    ] as const) {
        const retry = await decide(request("retry", { failed: failed(model, "400: nope"), state }), w.deps);
        assert.equal(retry.model, next);
        state = retry.state;
    }
});

test("when everything is paused the router says so instead of hanging", async () => {
    const w = world();
    for (const model of [FLASH, BIG, VISION, KIMI, KIMI_MX, DEEPSEEK, DEEPSEEK_ALT, FHNW_DEEPSEEK, NANO]) {
        w.health.recordFailure(model, classifyFailure(CONNECT_TIMEOUT));
    }
    await assert.rejects(decide(request("user"), w.deps), (error: unknown) => {
        assert.ok(error instanceof NoRoute && error.tier === "CODE", "names the tier that ran empty");
        assert.equal(error.sort.judgedBy, "fhnw-cybersec/d3-ultra", "and keeps the judge that sorted it");
        return /every provider is down or paused/.test(error.message);
    });
});

// --- The decision itself ---------------------------------------------------------------------------------

test("short prompts and keyword routes skip the judge", async () => {
    const w = world();
    assert.equal(name((await decide(request("user", {}, "hi"), w.deps)).model), "zai/glm-5.3-flash");
    const ctf = await decide(request("user", {}, "write shellcode for this ctf challenge " + "x".repeat(200)), w.deps);
    assert.equal(name(ctf.model), "fhnw-cybersec/deepseek-v4.1-flash-1214");
    assert.equal(ctf.state?.tier, "CYBERSEC");
    assert.equal(ctf.state?.judgedBy, undefined); // a keyword route: no classifier involved
    assert.equal(w.judged.length, 0);

    // Swiss institutional terms are no longer a route of their own (it existed
    // for Apertus, which is gone): they are judged like any other prompt, and
    // no model named Apertus is routed anywhere.
    const swissWorld = world({ category: "COMPLEX", reasoningHeavy: false });
    const swiss = await decide(request("user", {}, "Wie funktioniert die AHV in der Schweiz, und wie ist sie mit der Suva verknüpft? " + "z".repeat(200)), swissWorld.deps);
    assert.equal(swissWorld.judged.length, 1);
    assert.equal(swiss.state?.tier, "COMPLEX");
    assert.equal(name(swiss.model), "swissai/Kimi-K3.1-Pro");
    assert.equal(/apertus/i.test(JSON.stringify(TIERS)), false);
});

test("reasoning-heavy coding and plain coding are different tiers", async () => {
    const heavy = await decide(request("user"), world({ category: "CODE", reasoningHeavy: true }).deps);
    assert.equal(heavy.state?.tier, "CODE_REASONING");
    assert.equal(name(heavy.model), "swissai/Kimi-K3.1-Pro");
    const plain = await decide(request("user"), world({ category: "CODE", reasoningHeavy: false }).deps);
    assert.equal(plain.state?.tier, "CODE");
    assert.equal(name(plain.model), "swissai/DeepSeek-V4.1-Flash-1214");
});

test("a bare affirmation keeps the model that handled the task", async () => {
    const w = world({ category: "COMPLEX", reasoningHeavy: false });
    const route = await decide(request("user", { previous: { model: KIMI, thinkingLevel: "high" } }, "yes"), w.deps);
    assert.equal(name(route.model), "swissai/Kimi-K3.1-Pro");
    assert.equal(w.judged.length, 0);
});

test("compaction summaries and other direct requests go to flash", async () => {
    const route = await decide(request("direct"), world().deps);
    assert.equal(name(route.model), "zai/glm-5.3-flash");
    assert.equal(route.state, undefined);
});

// --- The table and the catalog ---------------------------------------------------------------------------

test("a rotating deployment is found by prefix, and a vanished exact id is reported", () => {
    const rotated = chat(FHNW, "deepseek-v4.1-flash-1017");
    const catalog = Catalog.of([rotated]);
    assert.equal(catalog.locate(TIERS.CYBERSEC[0]), rotated);
    assert.ok(missing(TIERS.CYBERSEC, Catalog.of([chat(ZAI, "glm-5.3")])).length === 1);
});

test("every tier lists at least one model that exists today, and shares no stale exact ids", () => {
    const w = world();
    const gaps = (Object.keys(TIERS) as Tier[]).flatMap((tier) => missing(TIERS[tier], w.catalog).map((candidate) => `${tier}: ${candidate.provider}/${candidate.id}`));
    assert.deepEqual(gaps, []);
});

test("classifiers, image models and the virtual model itself never route", () => {
    const catalog = Catalog.of([
        { ...chat(FHNW, "d3-ultra"), type: "classifier" } as unknown as Model<Api>,
        { ...chat(ROUTER, "auto"), api: "pi-virtual" } as unknown as Model<Api>,
    ]);
    assert.equal(catalog.locate({ provider: FHNW, id: "d3-ultra", match: "prefix" }), undefined);
    assert.equal(catalog.locate({ provider: ROUTER, id: "auto" }), undefined);
});

// --- Reading error messages ------------------------------------------------------------------------------

test("real error messages from the session logs classify as intended", () => {
    const cases: [string, string, string][] = [
        [CONNECT_TIMEOUT, "unreachable", "provider"],
        ["Connection error.: getaddrinfo ENOTFOUND api.z.ai", "unreachable", "provider"],
        ["Connection error.: other side closed (UND_ERR_SOCKET)", "unreachable", "provider"],
        ["terminated: read ETIMEDOUT", "overloaded", "provider"],
        ['429: {"error":{"message":"Too many requests"}}', "overloaded", "model"],
        ["503 Service Unavailable", "overloaded", "provider"],
        ['401: {"message":"Invalid access token","type":"authentication_error"}', "auth", "provider"],
        ["403: forbidden", "auth", "provider"],
        ['402: {"error":{"code":"insufficient_quota"}}', "quota", "provider"],
        ["404: model not found", "gone", "model"],
        ["No provider found", "gone", "model"],
        ["400: invalid schema for function", "request", "none"],
        ["Request timed out.: AggregateError (ETIMEDOUT)", "overloaded", "provider"],
    ];
    for (const [message, kind, scope] of cases) {
        const failure = classifyFailure(message);
        assert.deepEqual([failure.kind, failure.scope], [kind, scope], message);
    }
    // A number that merely looks like a status must not pause anything.
    assert.equal(classifyFailure("generated 401 tokens").scope, "none");
});

test("a provider avoided for the session stays avoided until re-checked, whatever succeeds", () => {
    const breaker = new CircuitBreaker();
    assert.equal(breaker.avoid(SWISSAI)?.type, "down");
    assert.equal(breaker.recordSuccess(KIMI), undefined);
    assert.equal(breaker.isAvailable(KIMI), false);
    assert.equal(breaker.recheck(SWISSAI)?.type, "up");
    assert.equal(breaker.isAvailable(KIMI), true);
});

// --- What a second round of testing found ----------------------------------------------------------------

test("a bare affirmation keeps the task's tier when the model handling it is paused", async () => {
    const w = world({ category: "COMPLEX", reasoningHeavy: false });
    w.health.recordFailure(KIMI, classifyFailure(CONNECT_TIMEOUT));
    const state = { tier: "COMPLEX" as const, tried: [] };
    const route = await decide(request("user", { previous: { model: KIMI, thinkingLevel: "high" }, state }, "go on"), w.deps);
    assert.equal(name(route.model), "zai/glm-5.3"); // the task's tier, not the short-prompt route to flash
    assert.equal(route.state, state); // and the turn's state is kept as it was
    assert.equal(w.judged.length, 0);
});

test("for an image, the text task decides who sees it; a vision report hands over to the keyword gates", async () => {
    const w = world({ category: "CODE", reasoningHeavy: false });
    const image = (text: string, after: object[] = []) => [{ type: "text", text }, { type: "image", data: "AA==", mimeType: "image/png" }, ...after];
    const demanding = await decide(request("user", {}, image("x".repeat(200))), w.deps);
    assert.equal(demanding.state?.tier, "IMAGE_DEMANDING");
    assert.equal(name(demanding.model), "zai/glm-5.4");

    const quick = await decide(request("user", {}, image("x".repeat(200))), world(null).deps);
    assert.equal(quick.state?.tier, "IMAGE_QUICK");
    assert.equal(name(quick.model), "zai/glm-5.3-flash");

    // vision-bridge.ts described the image as a message after the prompt, for the cybersec route: the gates below decide.
    const withReport = request("user", {}, image("how do I use nmap to scan this " + "y".repeat(200)));
    withReport.messages = [
        ...withReport.messages,
        { role: "user", content: "[vision-report: a screenshot of nmap output]", timestamp: 2 },
    ] as unknown as typeof withReport.messages;
    const cyber = await decide(withReport, world(null).deps);
    assert.equal(cyber.state?.tier, "CYBERSEC");
    assert.equal(name(cyber.model), "fhnw-cybersec/deepseek-v4.1-flash-1214");
});

test("a status pi phrases as `returned 429` pauses that model; numbers that are not statuses pause nothing", () => {
    const w = world();
    w.health.recordFailure(FHNW_DEEPSEEK, classifyFailure("POST https://llm.cybersec-fhnw.org/v1/systemone returned 429"));
    assert.equal(w.health.isAvailable(FHNW_DEEPSEEK), false);
    assert.equal(w.health.isAvailable(NANO), true); // the model, not the provider
    assert.equal(classifyFailure("generated 401 tokens and wrote 503 bytes").scope, "none");
    assert.equal(classifyFailure("error code: 404 model not found").kind, "gone");
});

test("a failure on an avoided provider does not lift the avoidance", () => {
    const breaker = new CircuitBreaker();
    breaker.avoid(SWISSAI);
    assert.equal(breaker.recordFailure(KIMI, classifyFailure(CONNECT_TIMEOUT)), undefined);
    assert.equal(breaker.down()[0]?.pinned, true);
    assert.equal(breaker.isAvailable(KIMI), false);
});

test("classifiers never route as chat models, and every tier resolves against today's catalog", () => {
    const w = world();
    assert.equal(w.catalog.locate({ provider: FHNW, id: "d3-ultra", match: "prefix" }), undefined); // classifiers do not route
    assert.deepEqual(missing((Object.values(TIERS) as Candidate[][]).flat(), w.catalog).map((c) => c.id), []);
});

test("the summary of a dead run says whether pi retried, and recognises a local network problem", () => {
    const dead = (target: Model<Api>, message: string) => ({ target, failure: classifyFailure(message) });
    assert.match(summarizeRun([]).line, /without a provider error/);
    assert.match(summarizeRun([dead(KIMI, CONNECT_TIMEOUT)]).line, /pi does not retry/);
    assert.match(summarizeRun([dead(KIMI, CONNECT_TIMEOUT), dead(KIMI, CONNECT_TIMEOUT), dead(KIMI, CONNECT_TIMEOUT)]).line, /^swissai\/Kimi-K3\.1-Pro \(connect timeout\) ×3: every automatic retry is used up\.$/);
    assert.match(summarizeRun([dead(KIMI, CONNECT_TIMEOUT), dead(DEEPSEEK, "HTTP 500")]).line, /×1, swissai\/DeepSeek-V4\.1-Flash-1214 \(HTTP 500\) ×1: every automatic retry is used up/);
    const network = summarizeRun([dead(KIMI, CONNECT_TIMEOUT), dead(BIG, "Connection error.: getaddrinfo ENOTFOUND api.z.ai")]);
    assert.match(network.line, /swissai, zai all failed to connect.*local network or a VPN/);
    assert.match(summarizeRun([dead(KIMI, "401: forbidden")]).line, /rejected its API key.*serving\.swissai\.svc\.cscs\.ch/);
    assert.match(summarizeRun([dead(KIMI, "maximum context length")]).line, /largest routed model/);
});

test("/route shows judges with their pauses, the last decision, and the last run's failures counted across retries", () => {
    const w = world();
    w.health.recordFailure(PPLX, classifyFailure("POST https://openrouter.ai/api/v1/decisions returned 429"));
    const lines = statusLines({
        health: w.health,
        catalog: w.catalog,
        last: { tier: "CODE", tried: [], judgedBy: "openrouter/perplexity/pplx-decider-v1.3:free", judgeMs: 180 },
        lastFailed: {
            tier: "CODE",
            failures: [
                { target: DEEPSEEK, failure: classifyFailure(CONNECT_TIMEOUT) },
                { target: KIMI_MX, failure: classifyFailure(CONNECT_TIMEOUT) },
            ],
        },
        judgeState: (judge) => (judge.id.includes("pplx") ? "ok" : judge.id.includes("nemotron") ? "not free" : "gone"),
    });
    const text = lines.join("\n");
    assert.match(text, /zai ✓\s+swissai ✓\s+fhnw-cybersec ✓/); // a rate-limited judge pauses the judge, not the provider
    assert.match(text, /▶ code\s/);
    assert.match(text, /code\s+.*swissai\/RCP-AIaaS\/DeepSeek-V4\.1-Flash-1214 → swissai\/CSCS-Inference\/DeepSeek-V4\.1-Flash-1214/);
    assert.match(text, /judges\s+✗ openrouter\/pplx-decider-v1\.3:free \(HTTP 429, paused 30 s\) → ✗ openrouter\/nemotron-3\.5-decision-8b:free \(not free\) → ✗ fhnw-cybersec\/d3-ultra \(gone\)/); // paused, paid, unlisted
    assert.match(text, /last decision\s+code, sorted by openrouter\/pplx-decider-v1\.3:free in 0\.2 s/);
    assert.match(text, /last run\s+.*\(2 failed attempts, code tier\)/);
    assert.match(statusLines({ health: w.health, catalog: w.catalog, last: undefined, lastFailed: undefined, judgeState: () => "ok" }).at(-1) ?? "", /no failed run to retry/);
});

test("the menu and the status agree on which providers the router routes between", () => {
    assert.deepEqual([...ROUTING_PROVIDERS], [ZAI, SWISSAI, FHNW]);
});

test("the router's own retry message continues the failed turn's tier instead of being judged as a new prompt", async () => {
    const w = world({ category: "SIMPLE", reasoningHeavy: false }); // a judge reading the message's wording would say SIMPLE
    w.health.recordFailure(KIMI, classifyFailure(CONNECT_TIMEOUT));
    const state = { tier: "COMPLEX" as const, tried: ["swissai/RCP-AIaaS/moonshotai/Kimi-K3.1-Pro"] };
    const message = `${RETRY_PREFIX}zai/glm-5.3 after swissai/Kimi-K3.1-Pro (connect timeout) failed. Continue the task from where the last response left off.`;
    // `previous` is an unrelated earlier flash answer: the task's tier must win over it.
    const route = await decide(request("user", { previous: { model: FLASH, thinkingLevel: "high" }, state }, message), w.deps);
    assert.equal(name(route.model), "zai/glm-5.3");
    assert.equal(w.judged.length, 0);
});

test("a compaction summary avoids a paused flash", async () => {
    const w = world();
    w.health.recordFailure(FLASH, classifyFailure("429"));
    assert.equal(name((await decide(request("direct"), w.deps)).model), "zai/glm-5.3");
});

// --- The judge chain, against a fake registry ------------------------------------------------------------

const PPLX_ID = "perplexity/pplx-decider-v1.3:free";
const NEMOTRON_ID = "nvidia/nemotron-3.5-decision-8b:free";
const D3_ID = "d3-ultra";
const FREE = { input: 0, output: 0 };

/** A registry whose classifiers answer however `respond` says, recording the calls. */
function registry(calls: string[], respond: (id: string, signal: AbortSignal) => Promise<unknown>, prices: Record<string, { input: number; output: number }> = {}): ExtensionContext {
    const listed = new Map([
        [`openrouter/${PPLX_ID}`, { provider: "openrouter", id: PPLX_ID, cost: prices[PPLX_ID] ?? FREE }],
        [`openrouter/${NEMOTRON_ID}`, { provider: "openrouter", id: NEMOTRON_ID, cost: prices[NEMOTRON_ID] ?? FREE }],
        [`fhnw-cybersec/${D3_ID}`, { provider: "fhnw-cybersec", id: D3_ID, cost: prices[D3_ID] ?? FREE }],
    ]);
    return {
        modelRegistry: {
            findOfType: (_type: string, provider: string, id: string) => listed.get(`${provider}/${id}`),
            classify: async (model: { id: string }, _context: unknown, options: { signal: AbortSignal }) => {
                calls.push(model.id);
                return respond(model.id, options.signal);
            },
        },
    } as unknown as ExtensionContext;
}

const codeAnswer = {
    stopReason: "stop",
    answers: { task: { type: "choice", choice: "CODE", probabilities: { CODE: 0.9 } }, reasoning: { type: "bool", probability: 0.2 } },
};

test("the judge order is: the free OpenRouter deciders first, d3-ultra last", () => {
    assert.deepEqual(
        JUDGES.map((judge) => `${judge.provider}/${judge.id}`),
        ["openrouter/" + PPLX_ID, "openrouter/" + NEMOTRON_ID, "fhnw-cybersec/" + D3_ID],
    );
});

test("sorting a prompt never costs money: a judge with a price, or an unknown one, is not asked", async () => {
    const calls: string[] = [];
    const ctx = registry(calls, async () => codeAnswer, { [PPLX_ID]: { input: 0.02, output: 0 } });
    const answer = await createJudge(500)("x".repeat(200), ctx, world(null).health, undefined);
    assert.deepEqual(calls, [NEMOTRON_ID]);
    assert.equal(answer?.judge.id, NEMOTRON_ID);
    assert.equal(isFree({ cost: { input: 0, output: 0 } }), true);
    assert.equal(isFree({ cost: { input: 0, output: 0.001 } }), false);
    assert.equal(isFree({}), false); // an unknown price is not a promise
});

test("a rate-limited pplx-decider is paused and nemotron answers; while paused, pplx-decider is not asked", async () => {
    const calls: string[] = [];
    const ctx = registry(calls, async (id) =>
        id === PPLX_ID ? { stopReason: "error", errorMessage: "POST https://openrouter.ai/api/v1/decisions returned 429", answers: {} } : codeAnswer,
    );
    const w = world(null);
    const answer = await createJudge(500)("x".repeat(200), ctx, w.health, undefined);
    assert.deepEqual(calls, [PPLX_ID, NEMOTRON_ID]);
    assert.deepEqual(answer?.verdict, { category: "CODE", reasoningHeavy: false });
    assert.equal(answer?.judge.id, NEMOTRON_ID);
    assert.equal(w.health.pause(PPLX)?.detail, "HTTP 429");

    await createJudge(500)("x".repeat(200), ctx, w.health, undefined);
    assert.deepEqual(calls.slice(2), [NEMOTRON_ID]); // skipped while paused
    w.advance(30_001);
    await createJudge(500)("x".repeat(200), ctx, w.health, undefined);
    assert.deepEqual(calls.slice(3), [PPLX_ID, NEMOTRON_ID]); // asked again once the pause is over
});

test("a judge that hits the router's deadline is paused as slow, and the next one answers", async () => {
    const calls: string[] = [];
    const ctx = registry(calls, (id, signal) => {
        if (id !== PPLX_ID) return Promise.resolve(codeAnswer);
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ stopReason: "aborted", errorMessage: "The operation was aborted due to timeout", answers: {} })));
    });
    const w = world(null);
    const started = Date.now();
    const answer = await createJudge(40)("x".repeat(200), ctx, w.health, undefined);
    assert.ok(Date.now() - started >= 40, "waited for the deadline");
    assert.equal(answer?.judge.id, NEMOTRON_ID);
    assert.equal(w.health.pause(PPLX)?.detail, "timeout");
});

test("cancelling the request is not held against the judge", async () => {
    const calls: string[] = [];
    const ctx = registry(calls, (_id, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ stopReason: "aborted", errorMessage: "The operation was aborted", answers: {} }))));
    const w = world(null);
    const request = new AbortController();
    setTimeout(() => request.abort(), 5);
    assert.equal(await createJudge(2_000)("x".repeat(200), ctx, w.health, request.signal), undefined);
    assert.equal(w.health.pause(PPLX), undefined);
});

test("a missing reasoning answer counts as reasoning-heavy, the conservative pick", async () => {
    const ctx = registry([], async () => ({ stopReason: "stop", answers: { task: { type: "choice", choice: "CODE" } } }));
    assert.deepEqual((await createJudge(500)("x".repeat(200), ctx, world(null).health, undefined))?.verdict, { category: "CODE", reasoningHeavy: true });
});
