// The routing policy: a pure function from a route request, the catalog and
// provider health to a physical model. Nothing here touches pi, so every
// decision can be tested with a fake catalog and a fake clock.

import type { Message } from "@earendil-works/pi-ai";
import type { ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { classifyFailure, modelKey, type CircuitBreaker } from "./health.ts";
import type { Answer } from "./judge.ts";
import { LAST_RESORT, TIERS, resolve, type Catalog, type Tier } from "./table.ts";

/**
 * Router state, kept by pi on the session branch: the tier this turn was
 * routed in, and the models that already failed in it.
 */
export interface RouterState {
    tier: Tier;
    tried: string[];
    /** Which classifier sorted the turn into its tier, and how long that took; absent on keyword and length routes. */
    judgedBy?: string;
    judgeMs?: number;
}

/** Nothing healthy is left to route to. Carries the tier and the judge behind it, so /route can still offer the right alternatives. */
export class NoRoute extends Error {
    readonly tier: Tier | undefined;
    readonly sort: Pick<RouterState, "judgedBy" | "judgeMs">;

    constructor(tier: Tier | undefined, sort: Pick<RouterState, "judgedBy" | "judgeMs"> = {}) {
        super(NO_ROUTE_MESSAGE);
        this.tier = tier;
        this.sort = sort;
    }
}

const NO_ROUTE_MESSAGE = "every provider is down or paused. /route shows the details and can retry on a model you pick.";

export interface Deps {
    catalog: Catalog;
    health: Pick<CircuitBreaker, "isAvailable">;
    judge(prompt: string, signal: AbortSignal | undefined): Promise<Answer | undefined>;
}

/** How /route's retry message starts, so the router recognises its own continuation. */
export const RETRY_PREFIX = "auto-router: retrying on ";

export async function decide(request: ModelRouteRequest<RouterState>, deps: Deps): Promise<ModelRoute<RouterState>> {
    const state = request.state;

    // Requests outside the agent loop (compaction summaries, etc.): flash.
    if (request.reason === "direct") return pick("DIRECT", request, deps, [], undefined);

    // A retry is pi handing back a failure. Resending to the model that just
    // failed spends every attempt on the same host, so move on to the next
    // healthy candidate of the turn's tier instead.
    if (request.reason === "retry" && request.failed) {
        const failure = classifyFailure(request.failed.message.errorMessage);
        const failedKey = modelKey(request.failed.model);
        // Without state (a session that predates it) the turn has to be sorted again.
        const sort = state ? undefined : await classify(request.messages, request.signal, deps);
        // A context overflow is not the provider's fault: go to the largest window.
        const tier = failure.kind === "overflow" ? "OVERFLOW" : (state?.tier ?? sort?.tier ?? "NO_JUDGE");
        const tried = [...new Set([...(state?.tried ?? []), failedKey])];
        const by = provenance(sort ?? state);
        return { ...pick(tier, request, deps, tried, failedKey, by), state: { tier, tried, ...by } };
    }

    // Tool follow-ups stay on the model handling the turn, which keeps the
    // prompt cache valid — unless that provider is paused.
    if (request.reason === "continuation") {
        const previous = request.previous;
        if (previous && deps.health.isAvailable(previous.model)) {
            return { model: previous.model, thinkingLevel: previous.thinkingLevel ?? request.thinkingLevel };
        }
        if (state) return { ...pick(state.tier, request, deps, state.tried, undefined, provenance(state)), state };
    }

    const text = userText(lastUserMessage(request.messages));
    // The router's own retry message (sent by /route) is a continuation, not
    // a new prompt: pi cannot mark it as such, so without this it would be
    // judged on its wording and land in the short-prompt route.
    if (state && text.startsWith(RETRY_PREFIX)) {
        return { ...pick(state.tier, request, deps, state.tried, undefined, provenance(state)), state };
    }
    // A one-word steering message keeps the model that handled the task so
    // far — or at least its tier when that provider is paused, so steering a
    // task cannot downgrade it to the short-prompt route.
    if (request.previous && CONTINUATION_PATTERN.test(text.trim())) {
        const previous = request.previous;
        if (deps.health.isAvailable(previous.model)) {
            return { model: previous.model, thinkingLevel: previous.thinkingLevel ?? request.thinkingLevel };
        }
        if (state) return { ...pick(state.tier, request, deps, state.tried, undefined, provenance(state)), state };
    }

    const sort = await classify(request.messages, request.signal, deps);
    const by = provenance(sort);
    return { ...pick(sort.tier, request, deps, [], undefined, by), state: { tier: sort.tier, tried: [], ...by } };
}

/** The judge behind a sort, as router state; a retry keeps what the turn already recorded. */
function provenance(sort: { judgedBy?: string; judgeMs?: number } | undefined): Pick<RouterState, "judgedBy" | "judgeMs"> {
    return sort?.judgedBy === undefined ? {} : { judgedBy: sort.judgedBy, judgeMs: sort.judgeMs };
}

/**
 * The first healthy candidate that `exclude` does not name; failing that, one
 * that did not fail last; failing that, anything healthy — a doomed attempt
 * beats a routing failure. A tier with nothing healthy falls back to
 * LAST_RESORT before giving up.
 */
function pick(
    tier: Tier,
    request: ModelRouteRequest<RouterState>,
    deps: Deps,
    exclude: readonly string[],
    failedLast: string | undefined,
    sort: Pick<RouterState, "judgedBy" | "judgeMs"> = {},
): ModelRoute<RouterState> {
    const candidates = TIERS[tier];
    const healthy = resolve(candidates, deps.catalog).filter((slot) => deps.health.isAvailable(slot.model));
    const skip = (keys: readonly string[]) => healthy.find((slot) => !keys.includes(modelKey(slot.model)));
    const slot = skip(exclude) ?? (failedLast ? skip([failedLast]) : undefined) ?? healthy[0];
    if (slot) return { model: slot.model, thinkingLevel: request.thinkingLevel };
    // A tier with nothing healthy left falls back to any routed zai model before giving up.
    const lastResort = resolve(LAST_RESORT, deps.catalog).find((slot) => deps.health.isAvailable(slot.model));
    if (lastResort) return { model: lastResort.model, thinkingLevel: request.thinkingLevel };
    throw new NoRoute(tier, sort);
}

/** Decide the tier for the latest user message. */
async function classify(messages: readonly Message[], signal: AbortSignal | undefined, deps: Deps): Promise<{ tier: Tier; judgedBy?: string; judgeMs?: number }> {
    const last = lastUserMessage(messages);
    const text = userText(last);

    // The text task decides who sees an image: quick work goes to the fast
    // flash, demanding or coding work to glm-5.4, with Kimi as the fallback.
    // With a vision report present (vision-bridge.ts described the image for
    // the cybersec route), fall through to the gates below.
    if (hasImages(last) && !hasVisionReport(messages)) {
        const answer = await deps.judge(text, signal);
        const category = answer?.verdict.category;
        return { tier: category === "COMPLEX" || category === "CODE" ? "IMAGE_DEMANDING" : "IMAGE_QUICK", ...judgeOf(answer) };
    }

    if (CYBERSEC_PATTERN.test(text)) return { tier: "CYBERSEC" };
    if (text.length <= SIMPLE_LIMIT) return { tier: "SIMPLE" };

    const answer = await deps.judge(text, signal);
    const verdict = answer?.verdict;
    const by = judgeOf(answer);
    switch (verdict?.category) {
        case "CYBERSEC":
            return { tier: "CYBERSEC", ...by };
        case "CODE":
            // Reasoning-bound coding goes to Kimi: she always thinks and has
            // the 1M window, while the SwissAI deepseek deployments serve
            // without a reasoning parser and with less context.
            return { tier: verdict.reasoningHeavy ? "CODE_REASONING" : "CODE", ...by };
        case "COMPLEX":
            return { tier: "COMPLEX", ...by };
        case "SIMPLE":
            return { tier: "SIMPLE", ...by };
        default:
            // No judge answered.
            return { tier: "NO_JUDGE" };
    }
}

function judgeOf(answer: Answer | undefined): { judgedBy?: string; judgeMs?: number } {
    return answer ? { judgedBy: modelKey(answer.judge), judgeMs: answer.ms } : {};
}

// Prompts at or below this length are trivially simple; no judge call.
const SIMPLE_LIMIT = 160; // chars

// Tag written by vision-bridge.ts on its injected vision report. Keep in
// sync with vision-bridge.ts.
const VISION_REPORT_MARKER = "[vision-report:";

// Bare affirmations keep the previous model, so a one-word steering message
// cannot downgrade the model already handling the task.
const CONTINUATION_PATTERN =
    /^(?:y|yes|yeah|yep|ok|okay|k|sure|go|go on|go ahead|continue|proceed|do it|keep going|next|more|please|pls)\b[.!]?\s*$/i;

// Cybersecurity fast path: deliberately precise terms only, since false
// positives cost a weaker chat model, and the judge covers everything in between.
const CYBERSEC_PATTERN = new RegExp(
    [
        "\\b(?:exploit\\w*|shellcode|keylogg?er|malware|ransomware|rootkit|botnet|backdoor)s?\\b",
        "\\b(?:pen-?test|penetration test|red ?team|purple team|privesc|privilege escalation)\\b",
        "\\b(?:brute[- ]forc|password crack|hash crack|wifi crack|wpa crack)\\w*\\b",
        "\\b(?:phish|deauth|arp spoof|mac spoof|packet sniff|reverse engineer|disassembl|decompil)\\w*\\b",
        "\\b(?:reverse shell|bind shell|command (?:and|&) control|c2 server|amsi bypass|edr bypass|sandbox detect)\\w*\\b",
        "\\b(?:zero[- ]day|0-?day|n-?day|cve-\\d|sql injection|xss|csrf|ssrf|path traversal|command injection|lfi|rfi|rce)\\b",
        "\\b(?:fuzz(?:er|ing|ed)?|ctf|capture the flag|osint|dorking|reversing)\\b",
        "\\b(?:metasploit|msfvenom|mimikatz|cobalt ?strike|aircrack|hashcat|nmap|wireshark|snort|yara|volatility|ghidra|radare2|ida pro)\\b",
    ].join("|"),
    "i",
);

function containsVisionMarker(message: Message): boolean {
    if (typeof message.content === "string") return message.content.includes(VISION_REPORT_MARKER);
    if (!Array.isArray(message.content)) return false;
    return message.content.some(
        (block) =>
            block.type === "text" &&
            typeof (block as { text?: unknown }).text === "string" &&
            (block as { text: string }).text.includes(VISION_REPORT_MARKER),
    );
}

function lastUserMessage(messages: readonly Message[]): Message | undefined {
    // Skip the vision bridge's injected report: it is projected into the
    // transcript as a user message AFTER the real prompt.
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role !== "user") continue;
        if (containsVisionMarker(message)) continue;
        return message;
    }
    return undefined;
}

function userText(message: Message | undefined): string {
    if (!message) return "";
    if (typeof message.content === "string") return message.content;
    return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function hasImages(message: Message | undefined): boolean {
    if (!message) return false;
    return typeof message.content !== "string" && message.content.some((block) => block.type === "image");
}

/** True when vision-bridge.ts has injected a report after the last user prompt. */
function hasVisionReport(messages: readonly Message[]): boolean {
    const lastUser = lastUserMessage(messages);
    const start = lastUser ? messages.indexOf(lastUser) + 1 : 0;
    return messages.slice(start).some(containsVisionMarker);
}
