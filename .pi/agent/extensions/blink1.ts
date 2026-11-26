/**
 * blink(1) extension for Pi.
 *
 * Ported from the opencode plugin of the same name. Requires the blink1
 * HTTP server (e.g. `blink1control2` or `blink1-tool server`) on localhost:8934.
 *
 * Behavior (interactive session only — child pi processes such as subagents
 * running in print mode are silenced via ctx.hasUI so they never touch the LED):
 * - Single flash in the session's color when a prompt is submitted.
 * - A short burst of flashes when Pi blocks on a user-facing prompt
 *   (confirmation dialogs, questions, inputs) — attention-grabbing, but it
 *   stops by itself instead of nagging until answered.
 * - Triple flash when the session is truly idle: agent settled, nothing
 *   queued, and still idle after a short debounce.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PALETTE = [
	"FF0000",
	"00FF00",
	"0066FF",
	"FFDD00",
	"00FFFF",
	"FF00FF",
	"FF8800",
	"FFFFFF",
];

const BLINK1_URL = "http://localhost:8934";
const SETTLE_DEBOUNCE_MS = 2000;
/** Flashes per blocking-prompt burst (5 × 200ms ≈ 1s), then the LED rests. */
const PROMPT_BLINKS = 5;

function sleep(ms: number) {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function sessionColor(sessionId: string): string {
	let hash = 0;
	for (let i = 0; i < sessionId.length; i++) {
		hash = ((hash << 5) - hash + sessionId.charCodeAt(i)) | 0;
	}
	return PALETTE[Math.abs(hash) % PALETTE.length];
}

async function blink1Flash(rgb: string, count: number, millis = 300) {
	try {
		await fetch(`${BLINK1_URL}/blink1/blink?rgb=${rgb}&count=${count}&millis=${millis}`);
	} catch {}
}

async function blink1Off() {
	try {
		await fetch(`${BLINK1_URL}/blink1/off`);
	} catch {}
}

/** Depth of concurrently open blocking UI prompts. */
let pendingPrompts = 0;

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		const color = sessionColor(ctx.sessionManager.getSessionId());
		void blink1Flash(color, 1, 500);
	});

	pi.on("ui_prompt_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		pendingPrompts++;
		void blink1Flash(sessionColor(ctx.sessionManager.getSessionId()), PROMPT_BLINKS, 200);
	});

	pi.on("ui_prompt_end", async () => {
		pendingPrompts = Math.max(0, pendingPrompts - 1);
		// Answered mid-burst: cut the remaining flashes short.
		if (pendingPrompts === 0) void blink1Off();
	});

	// Triple flash only when truly settled: nothing queued, still idle after
	// a short debounce (a settled run can be followed by queued work).
	pi.on("agent_settled", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		await sleep(SETTLE_DEBOUNCE_MS);
		try {
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		} catch {
			return; // stale context after session replacement/reload
		}
		pendingPrompts = 0;
		void blink1Off();
		void blink1Flash(sessionColor(ctx.sessionManager.getSessionId()), 3, 300);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		try {
			if (!ctx.hasUI) return;
		} catch {
			return;
		}
		pendingPrompts = 0;
		void blink1Off();
	});
}
