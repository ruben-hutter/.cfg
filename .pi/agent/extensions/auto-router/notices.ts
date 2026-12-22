// Everything the router says to the user, as plain text: the transcript
// cards, the toast, the footer and the /route table. Pure, so the wording is
// tested together with the decisions it describes (auto-router.test.ts).

import type { Api, Model } from "@earendil-works/pi-ai";
import type { CircuitBreaker, Failure, Mark, Target, Transition } from "./health.ts";
import { JUDGES } from "./judge.ts";
import type { RouterState } from "./policy.ts";
import { Catalog, ROUTING_PROVIDERS, TIERS, resolve, shortName, type Tier } from "./table.ts";

/** A note in the transcript. TUI-only: the model never sees it. */
export interface Card {
    lines: string[];
    tone: "error" | "warning" | "success" | "accent";
    at: number;
}

/** Where a new key comes from and how to install it, per provider. */
export const KEY_RENEWAL: Record<string, string> = {
    swissai: "https://serving.swissai.svc.cscs.ch/api_key\nthen: pass insert -m swissai/api-key",
    zai: "the z.ai console\nthen: pass insert -m zai/api-key",
    "fhnw-cybersec": "the FHNW CyberSec lab\nthen: pass insert -m fhnw/llm-api-key",
};

/** One failed request: which model, and why. */
export interface RunFailure {
    target: Target;
    failure: Failure;
}

/** What /route shows. */
export interface View {
    health: Pick<CircuitBreaker, "down" | "isAvailable" | "pause" | "now">;
    catalog: Catalog;
    /** The router state of the last routed request. */
    last: RouterState | undefined;
    /** The last run that ended in an error, if it was not followed by a successful one. */
    lastFailed: { tier: Tier | undefined; failures: readonly RunFailure[] } | undefined;
    /** Whether each judge is usable. Classifiers sit outside the chat catalog that `catalog` indexes. */
    judgeState: (judge: Target) => "ok" | "gone" | "not free";
}

export function duration(ms: number): string {
    if (!Number.isFinite(ms)) return "this session";
    return ms >= 60_000 ? `${Math.ceil(ms / 60_000)} min` : `${Math.max(1, Math.ceil(ms / 1_000))} s`;
}

export const toneOf = (kind: Mark["kind"]): Card["tone"] => (kind === "auth" || kind === "quota" ? "error" : "warning");

/** A provider or model just got paused. */
export function downLines({ provider, target, mark }: Extract<Transition, { type: "down" }>): string[] {
    const who = mark.scope === "provider" ? provider : shortName(target);
    if (mark.kind === "avoid") return [`${who} avoided for this session · /route undoes this`];
    const again = mark.streak > 1 ? "is still down" : "is down";
    return [`${who} ${again}: ${mark.detail} — routing around it for ${duration(mark.until - mark.since)} · /route`];
}

/** What killed a run, in plain words. */
export function summarizeRun(failures: readonly RunFailure[]): { title: string; line: string } {
    const first = failures[0];
    if (!first) return { title: "the request failed", line: "The turn failed without a provider error." };
    const unreachable = [...new Set(failures.filter((f) => f.failure.kind === "unreachable").map((f) => f.target.provider))];
    if (unreachable.length >= 2) {
        return {
            title: `${unreachable.join(", ")} unreachable`,
            line: `${unreachable.join(", ")} all failed to connect. When several providers are unreachable at once, the cause is usually the local network or a VPN rather than the providers.`,
        };
    }
    const provider = first.target.provider;
    if (first.failure.kind === "auth" || first.failure.kind === "quota") {
        const renewal = KEY_RENEWAL[provider] ?? `rotate the ${provider} credential`;
        return {
            title: `${provider}: ${first.failure.detail}`,
            line: `${provider} ${first.failure.kind === "auth" ? "rejected its API key" : "is out of quota or balance"} — automatic retries cannot fix that. Get a new key at ${renewal}, then restart pi; until then the router routes around ${provider}.`,
        };
    }
    if (first.failure.kind === "overflow") {
        return { title: "context overflow", line: "The conversation does not fit even on the largest routed model. /compact, drop large tool outputs, or start a new session." };
    }
    const counts = new Map<string, number>();
    for (const { target, failure } of failures) {
        const key = `${shortName(target)} (${failure.detail})`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const what = [...counts].map(([key, n]) => `${key} ×${n}`).join(", ");
    return {
        title: what,
        line: failures.length > 1 ? `${what}: every automatic retry is used up.` : `${what}. pi does not retry this kind of error.`,
    };
}

/**
 * `provider/<last path segment>`, except that models sharing a name keep
 * their namespace: SwissAI serves DeepSeek-V4.1-Flash-1214 from two of them.
 */
export function stopName(model: Model<Api>, ambiguous: ReadonlySet<string>): string {
    const parts = model.id.split("/");
    const named = shortName(model);
    const namespaced = `${model.provider}/${parts.length >= 3 ? `${parts[0]}/${parts[parts.length - 1]}` : model.id}`;
    return ambiguous.has(named) ? namespaced : named;
}

/** `provider/id` as the short name shown everywhere else. */
function shortKey(key: string): string | undefined {
    const slash = key.indexOf("/");
    return slash < 0 ? undefined : shortName({ provider: key.slice(0, slash), id: key.slice(slash + 1) });
}

/** The /route table: providers, tiers with live health, judges, and what happened last. */
export function statusLines(view: View): string[] {
    const { health, catalog, last, lastFailed } = view;
    const now = health.now();
    const down = health.down();

    const providers = ROUTING_PROVIDERS.map((provider) => {
        const paused = down.find((d) => d.provider === provider);
        if (!paused) return `${provider} ✓`;
        return paused.pinned ? `${provider} ✗ avoided this session` : `${provider} ✗ ${paused.detail}, paused ${duration(paused.remainingMs)}`;
    });

    const tiers = (Object.keys(TIERS) as Tier[]).map((tier) => {
        const names = resolve(TIERS[tier], catalog).map((slot) => shortName(slot.model));
        const ambiguous = new Set(names.filter((name, index) => names.indexOf(name) !== index));
        const stops = TIERS[tier].map((candidate) => {
            const model = catalog.locate(candidate);
            if (!model) return `✗ ${candidate.id.slice(candidate.id.lastIndexOf("/") + 1)} (gone)`;
            return health.isAvailable(model) ? stopName(model, ambiguous) : `✗ ${stopName(model, ambiguous)}`;
        });
        return `${last?.tier === tier ? "▶" : " "} ${tier.toLowerCase().padEnd(15)} ${stops.join(" → ")}`;
    });

    const judges = JUDGES.map((judge) => {
        const state = view.judgeState(judge);
        if (state !== "ok") return `✗ ${shortName(judge)} (${state})`;
        const mark = health.pause(judge);
        if (!mark) return shortName(judge);
        const why = mark.pinned ? "provider avoided this session" : `${mark.detail}, paused ${duration(mark.until - now)}`;
        return `✗ ${shortName(judge)} (${why})`;
    });

    // Keyword and length routes skip the judge; so did turns routed before this was recorded.
    const judge = last?.judgedBy ? shortKey(last.judgedBy) : undefined;
    const sorted = judge ? `sorted by ${judge} in ${((last?.judgeMs ?? 0) / 1_000).toFixed(1)} s` : "no classifier recorded";
    const decision = [`last decision   ${last ? `${last.tier.toLowerCase()}, ${sorted}` : "none yet in this session"}`];

    let run: string;
    if (!lastFailed) run = "no failed run to retry";
    else if (lastFailed.failures.length === 0) run = `no request could be sent: nothing healthy in the ${lastFailed.tier?.toLowerCase() ?? "?"} tier`;
    else run = `${summarizeRun(lastFailed.failures).title} (${lastFailed.failures.length} failed attempt${lastFailed.failures.length === 1 ? "" : "s"}, ${lastFailed.tier?.toLowerCase() ?? "?"} tier)`;

    return [
        providers.join("    "),
        ...tiers,
        `judges          ${judges.join(" → ")}`,
        ...decision,
        `last run        ${run}`,
    ];
}
