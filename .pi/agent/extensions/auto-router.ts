// Multi-provider auto router — virtual model `zai/auto` that picks the
// best-suited physical model for each request across zai and FHNW CyberSec.
//
// Routes:
//   zai/glm-5.3-flash            images, compaction summaries, last-resort fallback
//   zai/glm-5.3                  COMPLEX: multi-file work, subtle bugs, design
//   fhnw/glm-5.3-flash-nvfp4     SIMPLE: free quantized flash clone
//   fhnw/deepseek-v4.1-flash-1017 CYBERSEC: abliterated deepseek, no refusals
//   fhnw/d3-ultra                judge: System One decision model (classifier)
//
// Decision for each new user message (in order):
//   1. Short affirmations ("yes", "go on") stay on the model of the last
//      response, so steering a task does not downgrade mid-work.
//   2. Prompt contains images -> glm-5.3-flash (multimodal, proven).
//   3. Cybersecurity keywords -> deepseek (abliterated), any prompt length.
//   4. Text <= SIMPLE_LIMIT chars -> nvfp4, no extra call.
//   5. Otherwise one judge call classifies the task as SIMPLE, COMPLEX, or
//      CYBERSEC; route accordingly.
//
// The judge is d3-ultra on the FHNW provider (free, fast, image-aware,
// structured choice answers with probabilities). If it is unavailable, a
// local Ollama judge (qwen2.5:1.5b-instruct) answers the same three
// categories; if that fails too, route to glm-5.3-flash.
//
// Tool follow-ups and retries stay on the model already handling the turn
// (prompt-cache friendly). `direct` requests outside the agent loop, such as
// compaction summaries, go to glm-5.3-flash.
//
// Configure the local fallback judge with env vars:
//   PI_AUTO_JUDGE_URL    Ollama base URL  (default http://127.0.0.1:11434)
//   PI_AUTO_JUDGE_MODEL  judge model tag  (default qwen2.5:1.5b-instruct)
//
// Usage: select `zai/auto` in /model, or start with `pi --model zai/auto`.
// The footer shows the routed model, e.g. `auto • high → glm-5.3 • medium`.

import type { Message } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRoute,
	ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";

const ZAI = "zai";
const FHNW = "fhnw-cybersec";

const FLASH = "glm-5.3-flash"; // zai: cheap, fast, multimodal
const BIG = "glm-5.3"; // zai: strong
const NVFP4 = "glm-5.3-flash-nvfp4"; // fhnw: free flash clone
const DEEPSEEK = "deepseek-v4.1-flash-1017"; // fhnw: abliterated
const JUDGE_ID = "d3-ultra"; // fhnw: System One decision model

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

/** Route to the first model of `ids` that exists; throws if none does. */
function routeTo(
	request: ModelRouteRequest,
	ctx: ExtensionContext,
	ids: [provider: string, id: string][],
): ModelRoute {
	for (const [provider, id] of ids) {
		const model = findModel(ctx, provider, id);
		if (model) return { model, thinkingLevel: request.thinkingLevel };
	}
	throw new Error(`None of ${ids.map(([p, i]) => `${p}/${i}`).join(", ")} is in the catalog`);
}

function lastUserMessage(messages: readonly Message[]): Message | undefined {
	return messages.findLast((message) => message.role === "user");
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
	pi.registerVirtualModel({
		provider: ZAI,
		id: "auto",
		name: "Auto (zai + FHNW)",
		thinkingLevels: ["off", "low", "high"],
		// Largest of the routed models; shown before the first response.
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		async route(request, ctx) {
			// Requests outside the agent loop (compaction summaries, etc.): flash.
			if (request.reason === "direct") return routeTo(request, ctx, [[ZAI, FLASH]]);

			// Tool follow-ups and retries stay on the model handling the turn.
			if (request.reason !== "user") {
				const sticky = request.failed ?? request.previous;
				if (sticky) {
					return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? request.thinkingLevel };
				}
			}

			const last = lastUserMessage(request.messages);
			const text = userText(last);

			// One-word steering keeps the model that handled the task so far.
			if (request.previous && CONTINUATION_PATTERN.test(text.trim())) {
				return {
					model: request.previous.model,
					thinkingLevel: request.previous.thinkingLevel ?? request.thinkingLevel,
				};
			}

			// Only glm-5.3-flash is a proven multimodal chat model: image
			// prompts always go there (d3-ultra sees images but cannot chat).
			if (hasImages(last)) return routeTo(request, ctx, [[ZAI, FLASH], [FHNW, NVFP4]]);

			// Cybersecurity fast path at any prompt length: the abliterated
			// deepseek answers where aligned models refuse.
			if (CYBERSEC_PATTERN.test(text)) return routeTo(request, ctx, [[FHNW, DEEPSEEK], [ZAI, BIG]]);

			// Trivially short prompts skip the judge and run on the free clone.
			if (text.length <= SIMPLE_LIMIT) return routeTo(request, ctx, [[FHNW, NVFP4], [ZAI, FLASH]]);

			// d3-ultra classifies the task; Ollama is the offline fallback.
			const category =
				(await judgeRemote(text, ctx, request.signal)) ?? (await judgeLocal(text, request.signal));
			switch (category) {
				case "CYBERSEC":
					return routeTo(request, ctx, [[FHNW, DEEPSEEK], [ZAI, BIG]]);
				case "COMPLEX":
					return routeTo(request, ctx, [[ZAI, BIG], [ZAI, FLASH]]);
				case "SIMPLE":
					return routeTo(request, ctx, [[FHNW, NVFP4], [ZAI, FLASH]]);
				default:
					// No judge available: glm-5.3-flash, as before.
					return routeTo(request, ctx, [[ZAI, FLASH]]);
			}
		},
	});
}
