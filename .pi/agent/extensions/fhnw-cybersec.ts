// FHNW CyberSec LLM provider (https://llm.cybersec-fhnw.org/v1)
//
// Registers an OpenAI-compatible provider whose model list is discovered live
// from GET /v1/models (mirrors Nico's pi-sync wrapper, but native):
//   - refreshModels() fetches the live catalog when network is allowed
//     (pi startup trigger below, opening /model, ...) and persists a snapshot.
//   - If the fetch fails or we're offline, the last persisted snapshot is used.
//   - If discovery has never succeeded, the static fallback list below applies.
//
// The live catalog mixes two kinds of models, and both are registered:
//   - Chat models (OpenAI chat completions): every one is a reasoning model
//     using chat-template thinking kwargs (Nico's template). Input modalities
//     come from the server's `architecture.input_modalities` when reported —
//     qwen3.8-flash-next-strix is text+image, the rest are text.
//   - Decision models (System One protocol): d3-ultra answers structured
//     choice/score/noul questions on /v1/systemone and cannot chat
//     (`capabilities.chat_completions: false`). It is registered as a
//     `classifier` model with the `typesafe-system-one` API so extensions and
//     codemode scripts can use it via modelRegistry.classify(). It takes
//     images as data-URL strings in the `images` field (no opt-in header),
//     configured through per-model compat.
//
// Authentication is pi's standard flow: run /login and enter the API key
// (or put an "api_key" credential with a "!command" key into auth.json).
// The extension carries no key; pi resolves the stored credential per
// request and hands it to refreshModels() as context.credential.

import type {
	ClassifierAnswer,
	ClassifierContext,
	ClassifierResult,
	ProviderClassifier,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "fhnw-cybersec";
const BASE_URL = "https://llm.cybersec-fhnw.org/v1";
const FETCH_TIMEOUT_MS = 10_000;
const MAX_TOKENS = 65_536;
const DEFAULT_CONTEXT_WINDOW = 262_144;

type InputModality = "text" | "image";

/** Minimal catalog entry; everything else is regenerated deterministically. */
type ModelEntry = {
	id: string;
	contextWindow: number;
	type: "chat" | "classifier";
	input: InputModality[];
};

// Fallback catalog (verified against the live endpoint on 2026-07-23).
const FALLBACK_MODELS: ModelEntry[] = [
	{ id: "deepseek-v4.1-flash-1017", contextWindow: 1_048_576, type: "chat", input: ["text"] },
	{ id: "qwen3.8-flash-next-strix", contextWindow: 262_144, type: "chat", input: ["text", "image"] },
	{ id: "glm-5.3-flash-nvfp4", contextWindow: 1_048_576, type: "chat", input: ["text"] },
	{ id: "d3-ultra", contextWindow: 32_768, type: "classifier", input: ["text", "image"] },
];

// Nico's template: every chat model is a reasoning model using chat-template
// thinking kwargs.
function chatModel({ id, contextWindow, input }: ModelEntry) {
	return {
		type: "chat" as const,
		id,
		name: id,
		reasoning: true,
		thinkingLevelMap: {
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		},
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: MAX_TOKENS,
	};
}

// System One decision model: structured questions only, no chat completions.
// The FHNW server takes images as data-URL strings in the `images` field and
// needs no TypeSafe opt-in header (verified against the live endpoint).
function classifierModel({ id, contextWindow, input }: ModelEntry) {
	return {
		type: "classifier" as const,
		id,
		name: id,
		api: "typesafe-system-one",
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		compat: { imageInput: "images", sendImageOptInHeader: false },
	};
}

function toModelConfig(entry: ModelEntry) {
	return entry.type === "classifier" ? classifierModel(entry) : chatModel(entry);
}

function isPositiveNumber(value: unknown): value is number {
	return typeof value === "number" && value > 0;
}

/** Input modalities a server entry reports, normalized to pi's types. */
function serverInput(m: any): InputModality[] | undefined {
	const modalities: unknown = m?.architecture?.input_modalities ?? m?.modalities;
	if (!Array.isArray(modalities)) return undefined;
	const input: InputModality[] = [];
	if (modalities.includes("text")) input.push("text");
	if (modalities.includes("image")) input.push("image");
	return input.length > 0 ? input : undefined;
}

/** Decision models answer System One questions instead of chatting. */
function isDecisionModel(m: any): boolean {
	if (m?.capabilities?.decisions === true) return true;
	if (m?.api === "systemone") return true;
	const endpoints: unknown = m?.supported_endpoints;
	return (
		Array.isArray(endpoints) &&
		endpoints.some(
			(endpoint) => typeof endpoint === "string" && (endpoint.includes("systemone") || endpoint.includes("decisions")),
		)
	);
}

function entryFromServer(m: any, known: ModelEntry[]): ModelEntry | null {
	const id = m?.id;
	if (typeof id !== "string" || id.length === 0) return null;
	const prior = known.find((k) => k.id === id);
	const ctx = m.max_model_len ?? m.context_length ?? m.max_input_tokens;
	return {
		id,
		contextWindow: isPositiveNumber(ctx) ? ctx : (prior?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
		type: isDecisionModel(m) ? "classifier" : "chat",
		input: serverInput(m) ?? prior?.input ?? ["text"],
	};
}

// The persisted snapshot holds full model configs; only these fields matter,
// everything else is regenerated. Legacy snapshots written before classifier
// support mark every model as chat; a successful live fetch fixes them.
function storedEntries(stored: { models?: any[] } | undefined): ModelEntry[] {
	return (stored?.models ?? [])
		.filter((m) => typeof m?.id === "string")
		.map((m) => ({
			id: m.id as string,
			contextWindow: isPositiveNumber(m.contextWindow) ? m.contextWindow : DEFAULT_CONTEXT_WINDOW,
			type: m.type === "classifier" ? ("classifier" as const) : ("chat" as const),
			input: Array.isArray(m.input) && m.input.every((x: unknown) => x === "text" || x === "image")
				? (m.input as InputModality[])
				: (["text"] as InputModality[]),
		}));
}

// Server metadata wins for contextWindow and modalities; otherwise use what
// we already know about the model (snapshot first, then fallback list).
async function fetchLiveCatalog(
	key: string,
	known: ModelEntry[],
	signal?: AbortSignal,
): Promise<ModelEntry[]> {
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
	if (entries.length === 0) throw new Error("server returned no models");
	return entries;
}

// System One protocol client for POST /v1/systemone (d3-ultra). pi-ai ships
// this API for its built-in providers but does not export it for extensions,
// so this mirrors the wire format, validated against the live endpoint:
//   { model, state, questions } with `bool` questions sent as `noul`, images
//   as data-URL strings in `images` (the server's strict mode), and answers
//   { choice | score | noul } with probabilities and confidence.
function numberOrThrow(label: string, value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${label} returned an invalid ${field}`);
	}
	return value;
}

function recordOfNumbers(label: string, value: unknown, field: string): Record<string, number> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${label} returned invalid ${field}`);
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, probability]) => [
			key,
			numberOrThrow(label, probability, `probability for ${field}.${key}`),
		]),
	);
}

function parseAnswers(label: string, value: unknown, context: ClassifierContext): Record<string, ClassifierAnswer> {
	if (typeof value !== "object" || value === null) {
		throw new Error(`${label} returned an unexpected response`);
	}
	const answers: Record<string, ClassifierAnswer> = {};
	for (const [id, question] of Object.entries(context.questions)) {
		const answer = (value as Record<string, unknown>)[id];
		if (typeof answer !== "object" || answer === null) {
			throw new Error(`${label} did not return an answer for ${id}`);
		}
		const a = answer as Record<string, unknown>;
		if (question.type === "choice") {
			if (a.type !== "choice" || typeof a.choice !== "string") {
				throw new Error(`${label} did not return a choice answer for ${id}`);
			}
			answers[id] = {
				type: "choice",
				choice: a.choice,
				probabilities: recordOfNumbers(label, a.probabilities, `probabilities for ${id}`),
				confidence: numberOrThrow(label, a.confidence, `confidence for ${id}`),
			};
		} else if (question.type === "score") {
			if (a.type !== "score") {
				throw new Error(`${label} did not return a score answer for ${id}`);
			}
			answers[id] = {
				type: "score",
				score: numberOrThrow(label, a.score, `score for ${id}`),
				confidence: numberOrThrow(label, a.confidence, `confidence for ${id}`),
			};
		} else {
			// pi's public `bool` questions ride the wire-level `noul` type.
			if (a.type !== "noul") {
				throw new Error(`${label} did not return a bool answer for ${id}`);
			}
			answers[id] = { type: "bool", probability: numberOrThrow(label, a.noul, `noul for ${id}`) };
		}
	}
	return answers;
}

function parseUsage(value: unknown): ClassifierResult["usage"] {
	if (typeof value !== "object" || value === null) return undefined;
	const v = value as Record<string, unknown>;
	const input = v.input_tokens ?? v.input;
	const output = v.output_tokens ?? v.output;
	if (typeof input !== "number" || typeof output !== "number") return undefined;
	const totalTokens = input + output;
	// The service is free; catalog cost is zero.
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

const systemOneClassifier: ProviderClassifier = {
	async classify(model, context, options): Promise<ClassifierResult> {
		const output: ClassifierResult = {
			api: model.api,
			provider: model.provider,
			model: model.id,
			answers: {},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		try {
			const url = new URL("systemone", `${model.baseUrl.replace(/\/+$/u, "")}/`);
			const body: Record<string, unknown> = {
				model: model.id,
				state: context.state,
				questions: Object.fromEntries(
					Object.entries(context.questions).map(([id, question]) => [
						id,
						question.type === "bool" ? { ...question, type: "noul" } : question,
					]),
				),
			};
			if (context.images?.length) {
				// Strict mode: images must be data-URL strings in `images`.
				body.images = context.images.map((image) => `data:${image.mimeType};base64,${image.data}`);
			}
			const headers: Record<string, string> = { "content-type": "application/json" };
			if (options?.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
			Object.assign(headers, options?.headers ?? {});
			const response = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: options?.signal,
			});
			if (!response.ok) {
				throw new Error(`POST ${url} returned ${response.status}: ${await response.text()}`);
			}
			const parsed = (await response.json()) as Record<string, unknown>;
			if (typeof parsed.id === "string" && parsed.id) output.responseId = parsed.id;
			const usage = parseUsage(parsed.usage);
			if (usage) output.usage = usage;
			output.answers = parseAnswers("System One API", parsed.answers, context);
			return output;
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			return output;
		}
	},
};

export default function (pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER_ID, {
		name: "FHNW CyberSec LLM",
		baseUrl: BASE_URL,
		api: "openai-completions",
		models: FALLBACK_MODELS.map(toModelConfig),
		compat: {
			supportsReasoningEffort: false,
			thinkingFormat: "chat-template",
			chatTemplateKwargs: {
				thinking: { $var: "thinking.enabled" },
				reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
			},
		},
		classifiers: { "typesafe-system-one": systemOneClassifier },
		refreshModels: async (context) => {
			// Effective credential pi resolved from auth storage (auth.json).
			const key = context.credential?.type === "api_key" ? context.credential.key : undefined;
			const stored = storedEntries(context.stored);

			let live: ModelEntry[] | undefined;
			if (context.allowNetwork && key) {
				try {
					live = await fetchLiveCatalog(key, [...stored, ...FALLBACK_MODELS], context.signal);
				} catch {
					// Server unreachable: fall through to the last synced snapshot.
				}
			}

			// Only a successful live fetch refreshes the snapshot (and its checkedAt).
			if (live) {
				const models = live.map(toModelConfig);
				await context.publish({ persist: { models, checkedAt: Date.now() } });
				return models;
			}

			return (stored.length > 0 ? stored : FALLBACK_MODELS).map(toModelConfig);
		},
	});

	// Sync the live catalog in the background when a session starts.
	// Never block or crash startup on model discovery.
	pi.on("session_start", (_event, ctx) => {
		Promise.resolve()
			.then(() => ctx.modelRegistry.refresh({ allowNetwork: true, providers: [PROVIDER_ID] }))
			.catch(() => {});
	});
}
