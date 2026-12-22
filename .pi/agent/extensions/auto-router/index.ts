// Auto router: the virtual model `router/auto` plus everything around it that
// talks to pi — the event wiring, the notices, and the /route command.
//
// Select `router/auto` in /model or start with `pi --model router/auto`. The footer
// shows the routed model, e.g. `(router) auto • high → glm-5.3 • medium`, and while a
// provider is paused: `auto: swissai down (connect timeout) · /route`.
//
// When a request fails, the breaker in health.ts pauses the provider or the
// model that caused it, and pi's automatic retries are routed to the next
// healthy candidate of the same tier (policy.ts), so one dead provider costs
// one timeout rather than the turn. Every change is announced in the
// transcript, and a turn that dies anyway says why and points at /route.
// README.md describes the user's view.

import { spawn } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { VIRTUAL_MODEL_STATE_ENTRY, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { Box, Text } from "@earendil-works/pi-tui";
import { CircuitBreaker, classifyFailure, modelKey } from "./health.ts";
import { JUDGES, judge, judgeState } from "./judge.ts";
import { type Card, type RunFailure, KEY_RENEWAL, downLines, statusLines, summarizeRun, toneOf } from "./notices.ts";
import { NoRoute, RETRY_PREFIX, decide, type RouterState } from "./policy.ts";
import { Catalog, ROUTER, ROUTING_PROVIDERS, TIERS, ZAI, missing, resolve, shortName, type Tier } from "./table.ts";

const CARD = "auto-router";
const FOOTER = "auto-router";
/** How long a model picked in /route stays waiting for the request it was picked for. */
const OVERRIDE_TTL_MS = 60_000;

// A rejected key or an empty balance needs a human, so say so out loud
// instead of quietly routing around it all day. The stamp file makes the
// cooldown global rather than per pi process: parallel sessions hitting the
// same dead key produce one notification, not one per session.
const KEY_ALERT_COOLDOWN_MS = 60 * 60_000;
const keyAlertStamp = (provider: string) => `${homedir()}/.local/state/pi/key-alert-${provider}`;

function notifySend(summary: string, body: string): void {
    try {
        const proc = spawn("notify-send", ["--app-name=Pi", "--urgency=critical", summary, body], { stdio: "ignore" });
        proc.on("error", () => {}); // no desktop bus (headless, ssh): stay quiet
    } catch {
        /* notifications are best effort */
    }
}

/** Desktop alert that a provider needs a human: at most hourly per provider. */
function alertHuman(provider: string, kind: "auth" | "quota"): void {
    const stamp = keyAlertStamp(provider);
    const now = Date.now();
    try {
        if (now - statSync(stamp).mtimeMs < KEY_ALERT_COOLDOWN_MS) return;
    } catch {
        /* no stamp yet: first alert */
    }
    try {
        mkdirSync(dirname(stamp), { recursive: true });
        writeFileSync(stamp, new Date().toISOString());
    } catch {
        /* cooldown is best effort too */
    }
    const renewal = KEY_RENEWAL[provider] ?? `rotate the ${provider} credential and update its pass entry`;
    notifySend(
        `${provider}: ${kind === "auth" ? "API key rejected" : "quota or balance exhausted"}`,
        `Requests to ${provider} are failing with ${kind === "auth" ? "an auth error" : "a quota error"}; the router is routing around it.\n` +
            `Get a new key at ${renewal}.\nRestart pi afterwards: it caches the resolved pass value per process.`,
    );
}

/** The router state the session branch last recorded: what /route shows right after a resume. */
function storedState(ctx: ExtensionContext): RouterState | undefined {
    for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
        if (entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
        const data = entry.data as { provider?: string; modelId?: string; state?: RouterState } | undefined;
        // Sessions recorded before the router moved to its own namespace stored `zai`.
        if ((data?.provider === ROUTER || data?.provider === ZAI) && data.modelId === "auto" && data.state) return data.state;
    }
    return undefined;
}

export default function (pi: ExtensionAPI) {
    const health = new CircuitBreaker();
    /**
     * Failed requests since the run last settled. pi starts a new agent run
     * for every retry, so these must add up across agent_start events to
     * describe the whole turn.
     */
    let failures: RunFailure[] = [];
    /** The router state of the last routed request; kept for /route. */
    let last: RouterState | undefined;
    /** The last run that ended in an error, so /route can offer to retry it. */
    let lastFailed: { tier: Tier | undefined; failures: readonly RunFailure[] } | undefined;
    /** One-shot route set by /route ("Retry the failed turn on …"), for the request that follows. */
    let override: { model: Model<Api>; at: number } | undefined;
    let footerText: string | undefined;
    /** The latest context, for refreshing the footer from a timer. */
    let latest: ExtensionContext | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    /** Why route() itself gave up, for the card when the run settles. */
    let routingError: string | undefined;
    let gapsReported = false;
    /** Messages already learned from, so a repeated message_end cannot count twice. */
    const observed = new WeakSet<object>();

    const card = (lines: string[], tone: Card["tone"] = "accent") => pi.appendEntry<Card>(CARD, { lines, tone, at: Date.now() });

    /**
     * Footer status while any provider is paused; cleared when all are back.
     * It refreshes itself when the next pause ends, so it cannot outlive the
     * pause while the session sits idle.
     */
    const footer = (ctx: ExtensionContext) => {
        latest = ctx;
        if (!ctx.hasUI) return;
        const down = health.down();
        const text =
            down.length === 0
                ? undefined
                : `auto: ${down.map((d) => (d.pinned ? `${d.provider} avoided` : `${d.provider} down (${d.detail})`)).join(", ")} · /route`;
        if (text !== footerText) {
            footerText = text;
            ctx.ui.setStatus(FOOTER, text);
        }
        clearTimeout(expiryTimer);
        const ending = down.map((d) => d.remainingMs).filter((ms) => Number.isFinite(ms));
        if (ending.length > 0) expiryTimer = setTimeout(() => latest && footer(latest), Math.min(...ending) + 100);
    };

    /** Learn from a finished assistant message, exactly once. */
    const observe = (message: AssistantMessage, ctx: ExtensionContext) => {
        if (observed.has(message)) return;
        observed.add(message);
        if (message.api === "pi-virtual") return; // failed routing names the virtual model: that is the router's own error
        const { provider, model: id } = message;
        if (!provider || !id) return;
        const target = { provider, id };
        if (message.stopReason === "error") {
            const failure = classifyFailure(message.errorMessage);
            failures.push({ target, failure });
            const change = health.recordFailure(target, failure);
            if (change?.type === "down") {
                card(downLines(change), toneOf(change.mark.kind));
                if (change.mark.kind === "auth" || change.mark.kind === "quota") alertHuman(provider, change.mark.kind);
            }
        } else if (message.stopReason !== "aborted") {
            if (health.recordSuccess(target)) card([`${provider} is back.`], "success");
        }
        footer(ctx);
    };

    /** Once per process: the route slots that name no catalog entry. */
    const reportGaps = (catalog: Catalog, ctx: ExtensionContext) => {
        if (gapsReported) return;
        gapsReported = true;
        const gaps = (Object.keys(TIERS) as Tier[]).flatMap((tier) =>
            missing(TIERS[tier], catalog).map((candidate) => `${tier.toLowerCase()}: ${candidate.provider}/${candidate.id}${candidate.match ? ` (${candidate.match})` : ""}`),
        );
        const unusable = JUDGES.filter((judge) => judgeState(ctx, judge) !== "ok").map((judge) => `${judgeState(ctx, judge)}: ${shortName(judge)}`);
        if (gaps.length === 0 && unusable.length === 0) return;
        const lines: string[] = [];
        if (gaps.length > 0) {
            lines.push(`${gaps.length} route slot${gaps.length === 1 ? "" : "s"} without a model in the catalog; each falls through to the next candidate:`, ...gaps.map((gap) => `  ${gap}`));
        }
        if (unusable.length > 0) {
            lines.push(`${unusable.length} judge${unusable.length === 1 ? "" : "s"} that will not be asked:`, ...unusable.map((gap) => `  ${gap}`));
        }
        card(lines, "warning");
        if (ctx.hasUI) ctx.ui.notify(`auto-router: ${gaps.length} route slot${gaps.length === 1 ? "" : "s"} and ${unusable.length} judge${unusable.length === 1 ? "" : "s"} unusable — /route`, "warning");
    };

    const recheck = (provider: string, ctx: ExtensionContext) => {
        health.recheck(provider);
        card([`${provider}: pause cleared. The next request tries it again.`], "success");
        footer(ctx);
    };

    const avoid = (provider: string, ctx: ExtensionContext) => {
        health.avoid(provider);
        card([`${provider}: avoided for this session. /route undoes this.`], "warning");
        footer(ctx);
    };

    /** Continue the failed run on a model of the user's choice, through the virtual model. */
    const retryOn = (model: Model<Api>) => {
        const why =
            lastFailed && lastFailed.failures.length > 0
                ? [...new Set(lastFailed.failures.map(({ target, failure }) => `${shortName(target)} (${failure.detail})`))].join(", ") + " failed"
                : "the previous request could not be routed";
        override = { model, at: Date.now() };
        pi.sendMessage(
            {
                customType: "auto-router-retry",
                content: `${RETRY_PREFIX}${shortName(model)} after ${why}. Continue the task from where the last response left off.`,
                display: true,
            },
            { deliverAs: "followUp", triggerTurn: true },
        );
    };

    const switchModel = async (ctx: ExtensionContext, catalog: Catalog) => {
        // The picker mirrors /model when the session scopes its models.
        const models =
            ctx.scopedModels.length > 0
                ? ctx.scopedModels.map((scoped) => scoped.model)
                : resolve(
                      [...new Set(Object.values(TIERS).flat())],
                      catalog,
                  ).map((slot) => slot.model);
        const current = ctx.model;
        const labels = models.map((model) => shortName(model) + (current && current.provider === model.provider && current.id === model.id ? " (current)" : ""));
        const choice = await ctx.ui.select("Switch model", labels);
        if (!choice) return;
        const model = models[labels.indexOf(choice)];
        const ok = await pi.setModel(model);
        ctx.ui.notify(ok ? `Switched to ${shortName(model)}` : `No credentials for ${shortName(model)}`, ok ? "info" : "error");
    };

    const menu = async (ctx: ExtensionContext, catalog: Catalog) => {
        const down = health.down();
        const actions: { label: string; run: () => void | Promise<void> }[] = [];
        const tier = lastFailed?.tier;
        if (tier) {
            const failedTargets = new Set((lastFailed?.failures ?? []).map(({ target }) => modelKey(target)));
            for (const slot of resolve(TIERS[tier], catalog)) {
                const key = modelKey(slot.model);
                if (failedTargets.has(key) || !health.isAvailable(slot.model)) continue;
                actions.push({ label: `Retry the failed turn on ${shortName(slot.model)}`, run: () => retryOn(slot.model) });
                if (actions.length === 3) break;
            }
        }
        for (const paused of down) {
            actions.push(
                paused.pinned
                    ? { label: `Stop avoiding ${paused.provider}`, run: () => recheck(paused.provider, ctx) }
                    : { label: `Re-check ${paused.provider} now`, run: () => recheck(paused.provider, ctx) },
            );
        }
        for (const provider of ROUTING_PROVIDERS) {
            if (!down.some((paused) => paused.provider === provider)) actions.push({ label: `Avoid ${provider} for this session`, run: () => avoid(provider, ctx) });
        }
        actions.push({ label: "Switch model…", run: () => switchModel(ctx, catalog) });
        actions.push({ label: "Close", run: () => {} });
        const choice = await ctx.ui.select("Auto-router", actions.map((action) => action.label));
        await actions.find((action) => action.label === choice)?.run();
    };

    pi.registerEntryRenderer<Card>(CARD, (entry, { expanded }, theme) => {
        const { lines, tone, at } = entry.data ?? { lines: ["auto-router"], tone: "accent" as const, at: Date.now() };
        const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
        lines.forEach((line, index) =>
            box.addChild(new Text(theme.fg(index === 0 ? tone : "text", index === 0 ? `[auto] ${line}` : `       ${line}`), 0, 0)),
        );
        if (expanded) box.addChild(new Text(theme.fg("dim", new Date(at).toLocaleString()), 0, 0));
        return box;
    });

    pi.registerCommand("route", {
        description: "Auto-router: provider health, the routing table, and manual failover",
        handler: async (_args, ctx) => {
            const catalog = Catalog.of(ctx.modelRegistry.getAvailable());
            footer(ctx);
            card(
                statusLines({
                    health,
                    catalog,
                    last: last ?? storedState(ctx),
                    lastFailed,
                    judgeState: (judge) => judgeState(ctx, judge),
                }),
            );
            if (!ctx.hasUI) return;
            if (!ctx.isIdle()) {
                ctx.ui.notify("auto-router: wait until the agent is idle", "warning");
                return;
            }
            await menu(ctx, catalog);
        },
    });

    pi.on("message_end", (event, ctx) => {
        if (event.message.role === "assistant") observe(event.message, ctx);
    });

    pi.on("session_shutdown", () => clearTimeout(expiryTimer));

    // The run is over and pi will not continue on its own. An error is worth
    // explaining; a success means there is nothing left to retry.
    pi.on("agent_before_settle", (event, ctx) => {
        if (event.outcome === "completed") lastFailed = undefined;
        if (event.outcome !== "error") return;
        lastFailed = { tier: last?.tier, failures };
        const summary = routingError ? { title: "no healthy model left", line: routingError } : summarizeRun(failures);
        routingError = undefined;
        const entries = [...event.entries, { type: "custom" as const, customType: CARD, data: { lines: [summary.line, "/route retries on another model or re-checks a provider."], tone: "error" as const, at: Date.now() } }];
        if (ctx.hasUI) ctx.ui.notify(`Turn failed: ${summary.title} — /route`, "error");
        footer(ctx);
        return { entries };
    });

    // The next run starts with a clean slate; `lastFailed` keeps its own copy.
    pi.on("agent_settled", () => {
        failures = [];
    });

    pi.registerVirtualModel<RouterState>({
        provider: ROUTER,
        id: "auto",
        name: "Auto (zai + FHNW + SwissAI)",
        thinkingLevels: ["off", "low", "high"],
        // Largest of the routed models; shown before the first response.
        contextWindow: 1_000_000,
        maxTokens: 131_072,
        async route(request, ctx) {
            // A model picked in /route takes the next real request; compaction
            // summaries and other direct requests still route normally.
            const picked = override;
            override = undefined;
            if (picked && request.reason !== "direct" && Date.now() - picked.at < OVERRIDE_TTL_MS) {
                return { model: picked.model, thinkingLevel: request.thinkingLevel, state: request.state };
            }

            const catalog = Catalog.of(ctx.modelRegistry.getAvailable());
            reportGaps(catalog, ctx);
            let route;
            try {
                route = await decide(request, { catalog, health, judge: (prompt, signal) => judge(prompt, ctx, health, signal) });
            } catch (error) {
                // The turn's tier is known even when no model was left for it.
                if (error instanceof NoRoute) last = { tier: error.tier ?? last?.tier ?? "SIMPLE", tried: [], ...error.sort };
                routingError = error instanceof Error ? error.message.replace(/^auto-router:\s*/, "") : String(error);
                throw error;
            }

            if (request.reason !== "direct") {
                last = { tier: route.state?.tier ?? request.state?.tier ?? last?.tier ?? "SIMPLE", tried: [], ...(route.state ?? request.state ?? {}) };
                if (request.reason === "retry" && request.failed && modelKey(route.model) !== modelKey(request.failed.model)) {
                    const cause = classifyFailure(request.failed.message.errorMessage).detail;
                    card([`Retry ${last.tier.toLowerCase()}: ${shortName(request.failed.model)} failed (${cause}) → ${shortName(route.model)}.`], "warning");
                }
            }
            footer(ctx);
            return route;
        },
    });
}
