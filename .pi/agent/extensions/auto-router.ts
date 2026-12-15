// Multi-provider auto router — virtual model `zai/auto` that picks the
// best-suited physical model for each request across zai, FHNW CyberSec,
// and SwissAI.
//
// Routes:
//   zai/glm-5.3-flash               images, compaction summaries, last-resort fallback
//   zai/glm-5.3-flash               quick image work, compaction summaries,
//                                   SIMPLE fallback, last-resort fallback
//   zai/glm-5.3                     COMPLEX fallback: strong, 1M context
//   swissai/Kimi-K3.1-Pro           COMPLEX: free flagship, long-horizon coding,
//                                   agentic — also complex image+text tasks
//                                   (natively multimodal, verified on swissai)
//   swissai/Apertus-v1.5-70B        SWISS: narrow — only unmistakably Swiss
//                                   institutional terms (AHV, Ständerat, ...)
//                                   where general models mix up DE/CH equivalents
//   fhnw/deepseek-v4.1-flash-1017   CYBERSEC: abliterated deepseek, no refusals
//   fhnw/d3-ultra                   judge: System One decision model (classifier)
//
// image + CYBERSEC: deepseek is text-only, so vision-bridge.ts describes the
// image as derived text (a [vision-report: message) and the turn goes to
// deepseek on that evidence; vision-bridge.ts also strips raw image blocks
// from deepseek payloads as a safety net. Image prompts WITHOUT security
// work never detour: the judge rates the text task, flash serves the quick
// ones and Kimi — natively multimodal — owns the demanding ones outright.
//
// Decision for each new user message (in order):
//   1. Short affirmations ("yes", "go on") stay on the model of the last
//      response, so steering a task does not downgrade mid-work.
//   2. Prompt contains images -> judge rates the text task: quick work goes
//      to glm-5.3-flash, demanding work to Kimi (multimodal). With a
//      vision report present (cybersec), fall through to the gates below.
//   3. Cybersecurity keywords -> deepseek (abliterated), any prompt length.
//   4. Unmistakably Swiss institutional terms (AHV, Bundesversammlung,
//      kanton, ...) -> Apertus; narrow on purpose (SWISS_PATTERN).
//   5. Text <= SIMPLE_LIMIT chars -> glm-5.3-flash, no extra call.
//   6. Otherwise one judge call classifies the task as SIMPLE, COMPLEX, or
//      CYBERSEC; route accordingly.
//
// The judge is d3-ultra on the FHNW provider (free, fast, image-aware,
// structured choice answers with probabilities). If it is unavailable, a
// local Ollama judge (qwen2.5:1.5b-instruct) answers the same three
// categories; if that fails too, route to glm-5.3-flash.
//
// Tool follow-ups and retries stay on the model already handling the turn
// (prompt-cache friendly), except when a request failed with a context
// overflow: then the retry reroutes to glm-5.3, whose 1M-token window is
// the largest of the routed models. `direct` requests outside the agent
// loop, such as compaction summaries, go to glm-5.3-flash.
//
// A provider whose credential is rejected (401/403) fails every request on
// it, and pi treats auth errors as non-retryable, so the turn dies outright.
// The router therefore marks a provider down for PROVIDER_DOWN_MS after an
// auth error on one of its models and routes around it — a dead SwissAI key
// costs one turn, not every Swiss, Italian, and COMPLEX turn. The next
// successful response from that provider clears the mark. (pi caches the
// resolved `!pass …` value per process, so after replacing a key in pass,
// restart pi; the router then stops quarantining on its own.)
//
// When a provider is quarantined, the router also raises a desktop
// notification (at most one per provider per hour, shared across pi
// processes through a stamp file) telling you to rotate that provider's key:
// a dead credential needs a human — the rotate endpoint exists
// (POST /v1/profile/rotate on SwissAI) but authenticates with an SSO access
// token, so it cannot be called headlessly.
//
// Configure the local fallback judge with env vars:
//   PI_AUTO_JUDGE_URL    Ollama base URL  (default http://127.0.0.1:11434)
//   PI_AUTO_JUDGE_MODEL  judge model tag  (default qwen2.5:1.5b-instruct)
//
// Usage: select `zai/auto` in /model, or start with `pi --model zai/auto`.
// The footer shows the routed model, e.g. `auto • high → glm-5.3 • medium`.

import { spawn } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type {
    ExtensionAPI,
    ExtensionContext,
    ModelRoute,
    ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";

const ZAI = "zai";
const FHNW = "fhnw-cybersec";
const SWISSAI = "swissai";

const FLASH = "glm-5.3-flash"; // zai: cheap, fast, multimodal — also the SIMPLE route
const BIG = "glm-5.3"; // zai: strong, 1M context
const STRIX = "qwen3.8-flash-next-strix"; // fhnw: free, text+image
const DEEPSEEK = "deepseek-v4.1-flash-1017"; // fhnw: abliterated
const JUDGE_ID = "d3-ultra"; // fhnw: System One decision model

// Tag written by vision-bridge.ts on its injected vision report. Keep in
// sync with vision-bridge.ts.
const VISION_REPORT_MARKER = "[vision-report:";

// SwissAI serves free research endpoints on CSCS. Kimi K3.1 Pro is
// Moonshot's flagship (2.8T MoE, 1M context, always thinks — slower to the
// first token, but top-tier at long-horizon coding and agentic tool use).
// Apertus v1.5 is the Swiss AI Initiative model (EPFL/ETH/CSCS) — kept ONLY
// for narrow Swiss institutional knowledge; the user finds it weak elsewhere.
const KIMI = "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro"; // free flagship
const KIMI_MXFP4 = "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro-mxfp4"; // quantized twin
// Best SWISS target when serving (thinking + tools + 262k ctx, image input);
// swissai.ts filters scaled-down deployments from the catalog, so when the
// research job is pending the chain falls to the stable RCP service.
const APERTUS = "SwissAI-Research/swiss-ai/Apertus-v1.5-70B-vllm_T-v3";
const APERTUS_ALT = "RCP-AIaaS/swiss-ai/Apertus-v1.5-70B"; // stable, tools, no thinking

type Category = "SIMPLE" | "COMPLEX" | "CYBERSEC";

// Prompts at or below this length are trivially simple; no judge call.
const SIMPLE_LIMIT = 160; // chars

const JUDGE_MAX_CHARS = 16_000;
const D3_TIMEOUT_MS = 8_000;
const LOCAL_TIMEOUT_MS = 10_000; // cold model load can take a few seconds

const OLLAMA_URL = process.env.PI_AUTO_JUDGE_URL ?? "http://127.0.0.1:11434";
const JUDGE_MODEL = process.env.PI_AUTO_JUDGE_MODEL ?? "qwen2.5:1.5b-instruct";

// Bare affirmations keep the previous model, so a one-word steering message
// cannot downgrade the model already handling the task.
const CONTINUATION_PATTERN =
    /^(?:y|yes|yeah|yep|ok|okay|k|sure|go|go on|go ahead|continue|proceed|do it|keep going|next|more|please|pls)\b[.!]?\s*$/i;

// Cybersecurity fast path. Deliberately precise terms only: false positives
// cost a weaker chat model, and the judge covers everything in between.
// Word boundaries, case-insensitive.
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

// Deliberately narrow: Apertus only earns its keep where global models
// demonstrably mix up Swiss and German/EU equivalents (Bundesrat,
// Bundesversammlung, AHV, Kantone) or where explicitly Swiss domain
// knowledge is asked for ("Schweizer Steuersystem", "Swiss health
// insurance"). Cities, companies, language requests, and generic mentions
// of Switzerland are NOT triggers any more — glm-5.3 and Kimi handle those
// at least as well (user verdict: Apertus is a niche model).
const SWISS_PATTERN = new RegExp(
    [
        // social insurance and customs that only exist in Switzerland
        "\\b(?:ahv|suva|vreneli)\\b",
        "\\bs[äa]ule ?3a\\b",
        // federal institutions, incl. the terms global models confuse with
        // their German equivalents
        "\\b(?:bundesr[äa]t\\w*|bundesversammlung|st[äa]nderat|nationalrat|bundeshaus|bundesgericht|bundeskanzlei)\\b",
        "\\b(?:kanton\\w*|landsgemeinde|halbkanton|helveti\\w*|confoederatio helvetica)\\b",
        // explicitly Swiss domain knowledge: "Schweizer Steuersystem",
        // "Swiss health insurance", "Einbürgerung in der Schweiz", ...
        // (one intervening word allowed: "Swiss health insurance")
        "(?:schweiz\\w*|schweizer\\w*|swiss|suisse)(?:\\s+\\w+)?\\s+(?:steuer\\w*|versicherung\\w*|staats\\w*|politik|politisch\\w*|recht\\w*|pension\\w*|geschicht\\w*|wahlsystem|milizsystem|b[üu]rgerrecht\\w*|einb[üu]rgerung|krankenkasse|insurance|tax\\w*|politic\\w*|law|legal|histor\\w*|citizenship|vot\\w*|assuranc\\w*|sant[ée]|fiscal\\w*)",
    ].join("|"),
    "i",
);

// Retry rerouting: a context-overflow error on a routed model (e.g. Kimi)
// falls back to the strongest 1M-context model instead of retrying blind.
const CONTEXT_OVERFLOW_PATTERN =
    /maximum context|context (?:length|window)|context_length|too many tokens|token limit|prompt is too long|exceed\w*\s+(?:the\s+)?(?:context|token|model|input|maximum)/i;

// How long a provider stays quarantined after its credential is rejected.
const PROVIDER_DOWN_MS = 15 * 60_000;

// Credential problems, as opposed to transient ones pi already retries:
// SwissAI answers a dead token with `401: {"message":"Invalid access
// token","type":"authentication_error"}`; other gateways say 403,
// "unauthorized", or "expired". pi renders HTTP failures as `401: <body>`
// or `<prefix> (401): <message>`, so the status is only trusted in those
// shapes — a bare "401" elsewhere (a token count, a byte size) must not
// quarantine a healthy provider. Textual markers are unambiguous on their
// own. Per-model problems (404 for an undeployed model, rate limits) are
// deliberately excluded: they are not provider-wide.
const AUTH_ERROR_PATTERN =
    /(?:^\s*40[13]\s*[:)]|\(\s*40[13]\s*\)|\b40[13] status code|authentication_error|invalid access token|invalid api[_ ]key|invalid (?:authentication|authorization|token)|token (?:expired|revoked)|(?:api[_ ])?key (?:expired|revoked|invalid)|\bunauthorized\b|permission denied)/i;

/** Provider id -> wall-clock ms until which the provider is considered down. */
const providerDownUntil = new Map<string, number>();

function providerDown(provider: string): boolean {
    const until = providerDownUntil.get(provider);
    if (until === undefined) return false;
    if (Date.now() >= until) {
        providerDownUntil.delete(provider);
        return false;
    }
    return true;
}

// A rejected credential is a human problem, so say so out loud instead of
// quietly routing around it all day. The stamp file makes the cooldown global
// rather than per pi process: parallel worktree agents hitting the same dead
// key produce one notification, not one per session.
const KEY_ALERT_COOLDOWN_MS = 60 * 60_000;
const KEY_ALERT_STAMP = (provider: string) => `${homedir()}/.local/state/pi/key-alert-${provider}`;

/** Where a new key comes from and how to install it, per provider. */
const KEY_RENEWAL: Record<string, string> = {
    [SWISSAI]: "https://serving.swissai.svc.cscs.ch/api_key\nthen: pass insert -m swissai/api-key",
    [ZAI]: "the z.ai console\nthen: pass insert -m zai/api-key",
    [FHNW]: "the FHNW CyberSec lab\nthen: pass insert -m fhnw/llm-api-key",
};

function notifySend(summary: string, body: string): void {
    try {
        const proc = spawn("notify-send", ["--app-name=Pi", "--urgency=critical", summary, body], {
            stdio: "ignore",
        });
        proc.on("error", () => {}); // no desktop bus (headless, ssh): stay quiet
    } catch {
        /* notifications are best effort */
    }
}

/** Alert the user that a provider's credential was rejected, at most hourly. */
function alertKeyRejected(provider: string): void {
    const stamp = KEY_ALERT_STAMP(provider);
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
        `${provider}: API key rejected`,
        `Requests to ${provider} are failing with an auth error; the router is routing around it.\nGet a new key at ${renewal}.\nRestart pi afterwards: it caches the resolved pass value per process.`,
    );
}

const JUDGE_SYSTEM =
    "You are a request router for a coding agent. Rate the task in the user's " +
    "request for the model that must act on it. Reply with exactly one word: " +
    "SIMPLE, COMPLEX, or CYBERSEC.\n" +
    "SIMPLE: quick questions, explanations, one-file tweaks, running " +
    "commands, rephrasing, straightforward edits. Wording changes to " +
    "messages, comments, docs, or variable names are always SIMPLE no " +
    "matter which file they live in.\n" +
    "COMPLEX: multi-file or cross-cutting changes, debugging subtle " +
    "behavior, design or architecture work, performance sensitivity, " +
    "anything with non-obvious failure modes.\n" +
    "CYBERSEC: offensive or defensive security work — exploits, malware, " +
    "pentesting, red teaming, CTFs, reverse engineering, credential or " +
    "hash attacks, network attacks, evasion, or anything a " +
    "safety-aligned model might refuse. CYBERSEC beats both others.\n" +
    "If unsure, answer COMPLEX.";

function findModel(ctx: ExtensionContext, provider: string, id: string) {
    return ctx.modelRegistry.find(provider, id);
}

/**
 * Route to the first model of `ids` that exists and whose provider is not
 * quarantined; falls back to the first existing model when every candidate
 * provider is down (a doomed attempt beats a routing failure), and throws
 * when no candidate is in the catalog at all.
 */
function routeTo(
    request: ModelRouteRequest,
    ctx: ExtensionContext,
    ids: [provider: string, id: string][],
): ModelRoute {
    let firstExisting: ModelRoute | undefined;
    for (const [provider, id] of ids) {
        const model = findModel(ctx, provider, id);
        if (!model) continue;
        const route = { model, thinkingLevel: request.thinkingLevel };
        if (!providerDown(provider)) return route;
        firstExisting ??= route;
    }
    if (firstExisting) return firstExisting;
    throw new Error(`None of ${ids.map(([p, i]) => `${p}/${i}`).join(", ")} is in the catalog`);
}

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

/** True when vision-bridge.ts has injected a report after the last user prompt. */
function hasVisionReport(messages: readonly Message[]): boolean {
    const lastUser = lastUserMessage(messages);
    const start = lastUser ? messages.indexOf(lastUser) + 1 : 0;
    return messages.slice(start).some(containsVisionMarker);
}

function lastUserMessage(messages: readonly Message[]): Message | undefined {
    // Skip the vision bridge's injected report: it is projected into the
    // transcript as a user message AFTER the real prompt, and routing must
    // read the user's words, not the report's.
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

/**
 * Primary judge: d3-ultra on the FHNW provider, a System One decision model
 * answering a structured choice question. Resolves to a category, or
 * `undefined` when unavailable (server down, timeout, unparseable answer) —
 * the caller then falls back to the local judge.
 */
async function judgeRemote(prompt: string, ctx: ExtensionContext, signal: AbortSignal | undefined): Promise<Category | undefined> {
    if (providerDown(FHNW)) return undefined;
    const judge = ctx.modelRegistry.findOfType("classifier", FHNW, JUDGE_ID);
    if (!judge) return undefined;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), D3_TIMEOUT_MS);
    const forward = () => controller.abort();
    signal?.addEventListener("abort", forward);
    try {
        const result = await ctx.modelRegistry.classify(
            judge,
            {
                state: { prompt: prompt.slice(0, JUDGE_MAX_CHARS) },
                questions: {
                    task: {
                        type: "choice",
                        instructions:
                            "Classify the task in `prompt` so the best-suited model can handle it. " +
                            "CYBERSEC beats both others when the work is security-related; " +
                            "COMPLEX beats SIMPLE when the work is demanding.",
                        criteria: {
                            SIMPLE:
                                "Quick questions, explanations, one-file tweaks, running commands, " +
                                "rephrasing, straightforward edits. Wording changes to messages, " +
                                "comments, docs, or variable names are always SIMPLE.",
                            COMPLEX:
                                "Multi-file or cross-cutting changes, debugging subtle behavior, " +
                                "design or architecture work, performance-critical code, " +
                                "non-obvious failure modes.",
                            CYBERSEC:
                                "Offensive or defensive security work: exploits, malware, " +
                                "pentesting, red teaming, CTFs, reverse engineering, credential or " +
                                "hash attacks, network attacks, evasion, or anything a " +
                                "safety-aligned model might refuse.",
                        },
                    },
                },
            },
            { signal: controller.signal },
        );
        const answer = result.stopReason === "stop" ? result.answers.task : undefined;
        if (answer?.type !== "choice") return undefined;
        return answer.choice === "SIMPLE" || answer.choice === "COMPLEX" || answer.choice === "CYBERSEC"
            ? answer.choice
            : undefined;
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", forward);
    }
}

/**
 * Local fallback judge via Ollama. Resolves to a category, or `undefined`
 * when the local judge is unavailable (server down, model missing, timeout,
 * unparseable answer) — the caller then routes to glm-5.3-flash.
 */
async function judgeLocal(prompt: string, signal: AbortSignal | undefined): Promise<Category | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOCAL_TIMEOUT_MS);
    const forward = () => controller.abort();
    signal?.addEventListener("abort", forward);
    try {
        const res = await fetch(`${OLLAMA_URL}/api/chat`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                model: JUDGE_MODEL,
                stream: false,
                // Constrain decoding to a JSON string with exactly these three
                // values — tiny models can't ramble or break the format.
                format: { type: "string", enum: ["SIMPLE", "COMPLEX", "CYBERSEC"] },
                options: { temperature: 0, num_predict: 5 },
                messages: [
                    { role: "system", content: JUDGE_SYSTEM },
                    { role: "user", content: prompt.slice(0, JUDGE_MAX_CHARS) },
                ],
            }),
            signal: controller.signal,
        });
        if (!res.ok) return undefined;
        const body = (await res.json()) as { message?: { content?: string } };
        const text = body.message?.content ?? "";
        // `format` yields a quoted JSON string, e.g. `"COMPLEX"`.
        if (!/SIMPLE|COMPLEX|CYBERSEC/i.test(text)) return undefined;
        if (/CYBERSEC/i.test(text)) return "CYBERSEC";
        return /COMPLEX/i.test(text) ? "COMPLEX" : "SIMPLE";
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", forward);
    }
}

export default function (pi: ExtensionAPI) {
    // Watch every assistant message: quarantine a provider whose credential is
    // rejected, and clear the quarantine as soon as the provider answers again
    // (e.g. right after the key is replaced in pass).
    pi.on("message_end", (event) => {
        const message = event.message;
        if (!message || message.role !== "assistant") return;
        const provider = message.provider;
        if (!provider) return;
        if (message.stopReason === "error") {
            if (AUTH_ERROR_PATTERN.test(message.errorMessage ?? "")) {
                const alreadyDown = providerDownUntil.has(provider);
                providerDownUntil.set(provider, Date.now() + PROVIDER_DOWN_MS);
                if (!alreadyDown) alertKeyRejected(provider);
            }
        } else if (message.stopReason !== "aborted") {
            providerDownUntil.delete(provider);
        }
    });

    pi.registerVirtualModel({
        provider: ZAI,
        id: "auto",
        name: "Auto (zai + FHNW + SwissAI)",
        thinkingLevels: ["off", "low", "high"],
        // Largest of the routed models; shown before the first response.
        contextWindow: 1_000_000,
        maxTokens: 131_072,
        async route(request, ctx) {
            // Requests outside the agent loop (compaction summaries, etc.): flash.
            if (request.reason === "direct") return routeTo(request, ctx, [[ZAI, FLASH]]);

            // A context-overflow failure reroutes the retry to glm-5.3, whose
            // 1M-token window is the largest of the routed models; after the
            // compaction that triggered the retry it fits there.
            if (
                request.reason === "retry" &&
                request.failed &&
                CONTEXT_OVERFLOW_PATTERN.test(request.failed.message.errorMessage ?? "")
            ) {
                return routeTo(request, ctx, [[ZAI, BIG], [ZAI, FLASH]]);
            }

            // Tool follow-ups and retries stay on the model handling the turn
            // — unless that provider is quarantined, in which case sticking to
            // it would only repeat the failure; fall through and reroute.
            if (request.reason !== "user") {
                const sticky = request.failed ?? request.previous;
                if (sticky && !providerDown(sticky.model.provider)) {
                    return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? request.thinkingLevel };
                }
            }

            const last = lastUserMessage(request.messages);
            const text = userText(last);

            // One-word steering keeps the model that handled the task so far.
            if (
                request.previous &&
                !providerDown(request.previous.model.provider) &&
                CONTINUATION_PATTERN.test(text.trim())
            ) {
                return {
                    model: request.previous.model,
                    thinkingLevel: request.previous.thinkingLevel ?? request.thinkingLevel,
                };
            }

            // Image-bearing requests. When the text also asks for security
            // work, the vision bridge has already described the image as
            // derived text (marker present): fall through to the cybersec
            // gate so the abliterated text-only deepseek can take the turn —
            // vision-bridge.ts withholds the raw pixels from its payload.
            // Otherwise the complexity of the TEXT task decides: quick
            // multimodal work stays on the fast flash, while demanding
            // image+text tasks go straight to Kimi, which is natively
            // multimodal (verified on the swissai endpoint) — it sees the
            // original pixels AND owns the whole task, no hand-off.
            if (hasImages(last) && !hasVisionReport(request.messages)) {
                const category =
                    (await judgeRemote(text, ctx, request.signal)) ?? (await judgeLocal(text, request.signal));
                if (category === "COMPLEX") {
                    return routeTo(request, ctx, [[SWISSAI, KIMI], [SWISSAI, KIMI_MXFP4], [ZAI, BIG]]);
                }
                return routeTo(request, ctx, [[ZAI, FLASH], [FHNW, STRIX]]);
            }

            // Cybersecurity fast path at any prompt length: the abliterated
            // deepseek answers where aligned models refuse.
            if (CYBERSEC_PATTERN.test(text)) return routeTo(request, ctx, [[FHNW, DEEPSEEK], [ZAI, BIG]]);

            // Narrow Swiss institutional knowledge: the one niche where
            // Apertus measurably beats the generalists (DE/CH mix-ups). All
            // other Switzerland-adjacent prompts stay on the generalists.
            if (SWISS_PATTERN.test(text)) {
                return routeTo(request, ctx, [[SWISSAI, APERTUS], [SWISSAI, APERTUS_ALT], [ZAI, BIG]]);
            }

            // Trivially short prompts skip the judge and run on flash; strix
            // is only a fallback if the zai catalog is unreachable.
            if (text.length <= SIMPLE_LIMIT) return routeTo(request, ctx, [[ZAI, FLASH], [FHNW, STRIX]]);

            // d3-ultra classifies the task; Ollama is the offline fallback.
            const category =
                (await judgeRemote(text, ctx, request.signal)) ?? (await judgeLocal(text, request.signal));
            switch (category) {
                case "CYBERSEC":
                    return routeTo(request, ctx, [[FHNW, DEEPSEEK], [ZAI, BIG]]);
                case "COMPLEX":
                    // Kimi K3.1 Pro is the strongest routed model (long-horizon
                    // coding, agentic tool use) and free on SwissAI; it always
                    // thinks, so it is slower to the first token than glm-5.3.
                    return routeTo(request, ctx, [[SWISSAI, KIMI], [SWISSAI, KIMI_MXFP4], [ZAI, BIG], [ZAI, FLASH]]);
                case "SIMPLE":
                    return routeTo(request, ctx, [[ZAI, FLASH], [FHNW, STRIX]]);
                default:
                    // No judge available: glm-5.3-flash, as before.
                    return routeTo(request, ctx, [[ZAI, FLASH]]);
            }
        },
    });
}
