// SwissAI Research Inference provider (https://api.swissai.svc.cscs.ch/v1)
//
// Registers an OpenAI-compatible provider whose model list is discovered live
// from GET /v1/models, with a persisted snapshot and static fallback:
//   - refreshModels() fetches the live catalog when network is allowed
//     (session-start trigger below, opening /model, ...).
//   - On failure/offline, the last persisted snapshot is used.
//   - If discovery has never succeeded, the static fallback list applies.
//
// The endpoint serves many short-lived user research jobs alongside the
// stable CSCS-Inference / RCP-AIaaS / SwissAI-Research services. Discovery is
// filtered to chat models: embeddings, rerankers, and ASR (whisper) entries
// are skipped. Reasoning capability is detected from the vLLM launch args
// (--reasoning-parser); context windows from --max-model-len.
//
// Authentication is pi's standard flow: an "api_key" credential in auth.json
// ("!pass show swissai/api-key"); pi resolves it per request and hands it to
// refreshModels() as context.credential.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "swissai";
const BASE_URL = "https://api.swissai.svc.cscs.ch/v1";
const FETCH_TIMEOUT_MS = 10_000;
const MAX_TOKENS = 32_768;
const DEFAULT_CONTEXT_WINDOW = 131_072;

type ModelEntry = {
    id: string;
    contextWindow: number;
    reasoning: boolean;
    input: ("text" | "image")[];
};

/** Only used before the first successful live sync; kept tiny and stable. */
const FALLBACK_MODELS: ModelEntry[] = [
    { id: "CSCS-Inference/google/gemma-4-31B-it", contextWindow: 131_072, reasoning: false, input: ["text"] },
    { id: "RCP-AIaaS/zai-org/GLM-5.3-Flash", contextWindow: 131_072, reasoning: false, input: ["text"] },
];

/**
 * Context windows for models the server does not report one for (its
 * `--max-model-len` is missing on RCP-AIaaS). Kimi K3.1 Pro documents
 * 1,048,576 tokens (model card) and the live endpoint accepted 658k-token
 * probes, so the 131,072 default would trigger needless compaction.
 */
const KNOWN_CONTEXT_WINDOWS: Record<string, number> = {
    "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro": 1_048_576,
    "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro-mxfp4": 1_048_576,
};

/**
 * Apertus v1.5 exposes thinking as a chat-template flag (`thinking: true`)
 * that the vLLM reasoning parser separates into the `reasoning` field.
 * Without the flag the model rambles its reasoning into the answer text and
 * is measurably weaker on Swiss facts (verified against the live
 * SwissAI-Research endpoints). Only those endpoints accept the kwarg;
 * RCP-AIaaS ignores it and CSCS-Inference ships separate -thinking models.
 * The version suffix of the research deployments churns (_T-v3, ...), so
 * match the stable prefix instead of full ids.
 */
const APERTUS_THINKING_COMPAT = {
    thinkingFormat: "chat-template" as const,
    chatTemplateKwargs: { thinking: { $var: "thinking.enabled" } },
};
const APERTUS_THINKING_PREFIX = "SwissAI-Research/swiss-ai/Apertus-v1.5-";

/** Not chat models: skip ASR, embedding, reranker endpoints. */
function isChatModel(id: string, args: string): boolean {
    if (/whisper/i.test(id)) return false;
    if (/(embed|rerank)/i.test(id)) return false;
    if (args.includes("OllamaEmbed") || args.includes("reranker")) return false;
    return true;
}

function parseLaunchArgs(labels: Record<string, string> | undefined): string {
    return (labels?.framework_args ?? "") + " " + (labels?.servicelib_databindings ?? "");
}

function contextWindowFrom(args: string, prior: number): number {
    const match = args.match(/--max-model-len\s+(\d+)/);
    return match ? Number.parseInt(match[1], 10) : prior;
}

function inputModalitiesFrom(id: string, args: string, prior: ("text" | "image")[]): ("text" | "image")[] {
    // vision-capable openai serving image models
    if (/vision|vl|omni|llava/i.test(id) || /mmproj|--multimodal/i.test(args)) return ["text", "image"];
    return prior;
}

function entryFromServer(m: any, known: ModelEntry[]): ModelEntry | null {
    const id: unknown = m?.id;
    if (typeof id !== "string" || id.length === 0) return null;
    const labels: Record<string, string> | undefined = m.labels ?? m.metadata;
    const args = parseLaunchArgs(labels);
    if (!isChatModel(id, args)) return null;
    // Research deployments stay listed while scaled down ("status": "pending",
    // "has_service": false) and then fail every request with "No provider
    // found". Keep only servable entries: stable services report "status":
    // "ready"; entries without a status (older snapshots) stay.
    const status = typeof m?.status === "string" ? m.status : undefined;
    if (status !== undefined && status !== "ready") return null;
    const prior = known.find((k) => k.id === id);
    return {
        id,
        // Server-reported --max-model-len wins; otherwise the known override,
        // then the previous snapshot, then the default.
        contextWindow: contextWindowFrom(args, KNOWN_CONTEXT_WINDOWS[id] ?? prior?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
        reasoning: /--reasoning-parser/.test(args) || (prior?.reasoning ?? false),
        input: inputModalitiesFrom(id, args, prior?.input ?? ["text"]),
    };
}

function toModelConfig(e: ModelEntry) {
    return {
        type: "chat" as const,
        id: e.id,
        name: e.id,
        reasoning: e.reasoning,
        input: e.input,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, // research service, free
        contextWindow: e.contextWindow,
        maxTokens: Math.min(MAX_TOKENS, e.contextWindow),
        ...(e.id.startsWith(APERTUS_THINKING_PREFIX) && e.id.includes("vllm") ? { compat: APERTUS_THINKING_COMPAT } : {}),
    };
}

async function fetchLiveCatalog(key: string, known: ModelEntry[], signal?: AbortSignal): Promise<ModelEntry[]> {
    const signals = [AbortSignal.timeout(FETCH_TIMEOUT_MS)];
    if (signal) signals.push(signal);

    const response = await fetch(`${BASE_URL}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.any(signals),
    });
    if (!response.ok) throw new Error(`GET ${BASE_URL}/models -> ${response.status}`);

    const body = await response.json();
    const entries = (body?.data ?? [])
        .map((m: any) => entryFromServer(m, known))
        .filter((entry: ModelEntry | null): entry is ModelEntry => entry !== null);
    if (entries.length === 0) throw new Error("server returned no chat models");
    return entries;
}

export default function (pi: ExtensionAPI) {
    pi.registerProvider(PROVIDER_ID, {
        name: "SwissAI Research",
        baseUrl: BASE_URL,
        api: "openai-completions",
        models: FALLBACK_MODELS.map(toModelConfig),
        refreshModels: async (context) => {
            const key = context.credential?.type === "api_key" ? context.credential.key : undefined;
            const stored = (context.stored?.models ?? []) as ModelEntry[];

            let live: ModelEntry[] | undefined;
            if (context.allowNetwork && key) {
                try {
                    live = await fetchLiveCatalog(key, [...stored, ...FALLBACK_MODELS], context.signal);
                } catch {
                    // Unreachable: fall through to the last synced snapshot.
                }
            }

            if (live) {
                const models = live.map(toModelConfig);
                await context.publish({ persist: { models, checkedAt: Date.now() } });
                return models;
            }

            return (stored.length > 0 ? stored : FALLBACK_MODELS).map(toModelConfig);
        },
    });

    // Refresh the live catalog in the background at session start.
    pi.on("session_start", (_event, ctx) => {
        Promise.resolve()
            .then(() => ctx.modelRegistry.refresh({ allowNetwork: true, providers: [PROVIDER_ID] }))
            .catch(() => {});
    });
}
