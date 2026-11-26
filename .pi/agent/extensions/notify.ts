/**
 * Desktop notifications for pi (Linux): notify-send plus a sound clip, and the
 * writer side of the attention-queue spool (~/.local/state/pi/attention) that
 * the alt+f picker (~/scripts/tmux_session_manager.sh) and tmux hooks consume.
 *
 * Notifies only for the interactive session (ctx.hasUI) and only when pi
 * blocks on a user prompt or is truly idle (settled, nothing queued, stable
 * for a short debounce). Headless child pi processes are silenced.
 *
 * Label precedence: /name session name > tmux session name > cwd basename.
 *
 * Spool protocol: notify.ts is the only WRITER; the tmux hooks and the picker
 * only delete. An entry exists while a pi session is alive, in tmux, and
 * waiting on the user. See ~/scripts/pi_attention_hook.sh for the other side.
 */

import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Urgency = "low" | "normal" | "critical";
type AttentionKind = "finished" | "input";

type AttentionEntry = {
	session_id: string;
	label: string;
	kind: AttentionKind;
	tmux_session: string; // display name
	tmux_session_id: string; // $id — the only stable handle hooks get back
	tmux_window: string; // @id
	tmux_pane: string; // %id
	cwd: string;
	pid: number;
	timestamp: number; // epoch ms
};

const SETTLE_DEBOUNCE_MS = 2000;
const LGTM_SOUND_DIR = `${homedir()}/.local/share/sounds/pi`;
const FALLBACK_SOUND_DIR = "/usr/share/sounds/freedesktop/stereo";
const ATTENTION_DIR = `${homedir()}/.local/state/pi/attention`;

/** Set by ask-user.ts: follow-up prompts where one notification is enough. */
const SUPPRESS_NEXT_PROMPT_NOTIFY = "__pi_askUser_suppressNextPromptNotification";

const EVENT_SOUNDS = {
	input: { clip: "hey-team.mp3", fallback: "message-new-instant.oga" },
	finished: { clip: "bot-says-done.mp3", fallback: "complete.oga" },
} as const;

function sleep(ms: number) {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Run a shell snippet once, resolve its stdout; cached per snippet. */
const probeCache = new Map<string, Promise<string | undefined>>();
function probeCommand(snippet: string): Promise<string | undefined> {
	let promise = probeCache.get(snippet);
	if (!promise) {
		promise = new Promise((resolve) => {
			const proc = spawn("sh", ["-c", snippet], { stdio: ["ignore", "pipe", "ignore"] });
			let out = "";
			proc.stdout.on("data", (chunk) => (out += chunk));
			proc.on("error", () => resolve(undefined));
			proc.on("close", (code) => resolve(code === 0 ? out.trim() || undefined : undefined));
		});
		probeCache.set(snippet, promise);
	}
	return promise;
}

const playerPromise = probeCommand("command -v pw-play || command -v paplay");
const notifySendPromise = probeCommand("command -v notify-send");

/** Fire-and-forget desktop notification; never crashes pi on spawn failure. */
function notify(opts: { summary: string; body?: string; icon?: string; urgency?: Urgency; transient?: boolean }) {
	void notifySendPromise.then((bin) => {
		if (!bin) return;
		const args = ["--app-name=Pi"];
		if (opts.icon) args.push(`--icon=${opts.icon}`);
		args.push(`--urgency=${opts.urgency ?? "normal"}`);
		if (opts.transient) args.push("--transient");
		args.push(opts.summary);
		if (opts.body) args.push(opts.body);
		// 'error' handler is required: async spawn failures (ENOENT) escape try/catch
		const proc = spawn(bin, args, { stdio: "ignore" });
		proc.on("error", () => {});
		proc.unref();
	});
}

/** tmux display-message pinned to THIS pane. Undefined outside tmux. */
async function tmuxDisplay(format: string): Promise<string | undefined> {
	if (!process.env.TMUX) return undefined;
	try {
		const args = ["display-message", "-p"];
		// Pin to our pane: unpinned, formats expand for the client's VIEWED pane.
		if (process.env.TMUX_PANE) args.push("-t", process.env.TMUX_PANE);
		args.push(format);
		const proc = spawn("tmux", args, { stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		proc.stdout.on("data", (chunk) => (out += chunk));
		proc.on("error", () => {});
		await new Promise((resolve) => proc.on("close", resolve));
		const text = out.trim();
		return text || undefined;
	} catch {
		return undefined;
	}
}

async function getTmuxTarget(): Promise<
	{ session: string; sessionId: string; window: string; pane: string } | undefined
> {
	const out = await tmuxDisplay("#{session_name}\t#{session_id}\t#{window_id}\t#{pane_id}");
	if (!out) return undefined;
	const [session, sessionId, window, pane] = out.split("\t");
	if (!session || !sessionId || !window || !pane) return undefined;
	return { session, sessionId, window, pane };
}

// --- attention spool ----------------------------------------------------------

function sessionIdFrom(ctx: unknown): string | undefined {
	try {
		const id = (ctx as { sessionManager?: { getSessionId?: () => unknown } })?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

// pi session ids are uuids; safe as filenames
const attentionFile = (sessionId: string) => `${ATTENTION_DIR}/${sessionId}.json`;

/** Write/update this session's entry (atomic via tmp+rename). */
function enqueueAttention(entry: AttentionEntry): void {
	try {
		mkdirSync(ATTENTION_DIR, { recursive: true });
		const tmp = `${ATTENTION_DIR}/.${entry.session_id}.tmp`;
		writeFileSync(tmp, JSON.stringify(entry));
		renameSync(tmp, attentionFile(entry.session_id));
	} catch {}
}

function dequeueAttention(sessionId: string | undefined): void {
	if (!sessionId) return;
	try {
		rmSync(attentionFile(sessionId), { force: true });
	} catch {}
}

function readAttention(sessionId: string): AttentionEntry | undefined {
	try {
		return JSON.parse(readFileSync(attentionFile(sessionId), "utf8")) as AttentionEntry;
	} catch {
		return undefined;
	}
}

/** How many OTHER sessions are currently waiting. */
function countOtherAttention(sessionId: string | undefined): number {
	try {
		return readdirSync(ATTENTION_DIR).filter((f) => f.endsWith(".json") && f !== `${sessionId}.json`).length;
	} catch {
		return 0;
	}
}

const suffix = (n: number) => (n > 0 ? ` — and ${n} more waiting` : "");

// --- sounds -------------------------------------------------------------------

async function playSound(event: keyof typeof EVENT_SOUNDS) {
	const player = await playerPromise;
	if (!player) return;
	const { clip, fallback } = EVENT_SOUNDS[event];
	const file = existsSync(`${LGTM_SOUND_DIR}/${clip}`)
		? `${LGTM_SOUND_DIR}/${clip}`
		: `${FALLBACK_SOUND_DIR}/${fallback}`;
	try {
		const proc = spawn(player, [file], { stdio: "ignore" });
		proc.on("error", () => {});
		proc.unref();
	} catch {}
}

// --- main ---------------------------------------------------------------------

/**
 * True when the interactive session is really done: agent idle, nothing
 * queued, and still idle after the debounce. False if the context went stale.
 */
async function reallyIdle(ctx: { isIdle(): boolean; hasPendingMessages(): boolean }): Promise<boolean> {
	if (!ctx.isIdle() || ctx.hasPendingMessages()) return false;
	await sleep(SETTLE_DEBOUNCE_MS);
	try {
		return ctx.isIdle() && !ctx.hasPendingMessages();
	} catch {
		return false;
	}
}

export default function (pi: ExtensionAPI) {
	let cwdBase = "pi";
	let sessionName: string | undefined;
	/** Off by default (music-friendly); /sound re-enables it. Resets on restart. */
	let soundEnabled = false;

	const label = async (): Promise<string> =>
		sessionName ?? (await tmuxDisplay("#S")) ?? cwdBase;

	/** Spool an attention entry for this session (tmux sessions only). */
	const enqueue = async (kind: AttentionKind, ctx: { hasUI: boolean }) => {
		if (!ctx.hasUI || !process.env.TMUX) return;
		const sessionId = sessionIdFrom(ctx);
		const target = sessionId ? await getTmuxTarget() : undefined;
		if (!target) return;
		enqueueAttention({
			session_id: sessionId!,
			label: await label(),
			kind,
			tmux_session: target.session,
			tmux_session_id: target.sessionId,
			tmux_window: target.window,
			tmux_pane: target.pane,
			cwd: process.cwd(),
			pid: process.pid,
			timestamp: Date.now(),
		});
	};

	pi.on("session_start", async (event, ctx) => {
		if (!ctx.hasUI) return;
		cwdBase = ctx.cwd.replace(/\/+$/, "").split("/").pop() || "pi";
		sessionName = pi.getSessionName() ?? undefined;
		// A session that reloaded while idle already fired agent_settled under the
		// previous extension code; treat reload-time idleness as finished. If the
		// user is viewing the pane, the focus hook dequeues it right away.
		if (event.reason === "reload" && ctx.isIdle() && !ctx.hasPendingMessages()) {
			await enqueue("finished", ctx);
		}
	});

	pi.on("session_info_changed", async (event, ctx) => {
		sessionName = event.name;
		// Keep the spooled entry in sync with renames (/name).
		const sessionId = sessionIdFrom(ctx);
		if (!sessionName || !sessionId) return;
		const entry = readAttention(sessionId);
		if (entry) {
			entry.label = sessionName;
			enqueueAttention(entry);
		}
	});

	pi.registerCommand("sound", {
		description: "Toggle notification sounds (usage: /sound [on|off])",
		handler: async (args, ctx) => {
			const mode = args.trim().toLowerCase();
			soundEnabled = mode === "on" ? true : mode === "off" ? false : !soundEnabled;
			ctx.ui.notify(
				`Notification sounds ${soundEnabled ? "on" : "off (muted for this session)"}`,
				soundEnabled ? "info" : "warning",
			);
		},
	});

	// Pi is blocked on a user-facing prompt.
	pi.on("ui_prompt_start", async (event, ctx) => {
		if (!ctx.hasUI) return;
		const g = globalThis as Record<string, unknown>;
		if (g[SUPPRESS_NEXT_PROMPT_NOTIFY] === true) {
			g[SUPPRESS_NEXT_PROMPT_NOTIFY] = false;
			return;
		}
		const kindLabel =
			event.kind === "confirm" ? "needs approval" : event.kind === "select" ? "needs a choice" : "has a question";
		await enqueue("input", ctx);
		notify({
			summary: `${await label()}: Pi ${kindLabel}`,
			body: `${event.title ?? "Your input is needed"}${suffix(countOtherAttention(sessionIdFrom(ctx)))}`,
			icon: event.kind === "confirm" ? "dialog-password" : "dialog-question",
			urgency: "normal",
			transient: true,
		});
		if (soundEnabled) playSound("input");
	});

	// Work resumed: no longer waiting on the user.
	pi.on("agent_start", async (_event, ctx) => {
		dequeueAttention(sessionIdFrom(ctx));
	});

	// Truly idle: settled, nothing queued, still idle after the debounce.
	pi.on("agent_settled", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		if (!(await reallyIdle(ctx))) return;
		await enqueue("finished", ctx);
		notify({
			summary: `${await label()}: Pi finished`,
			body: `Session is idle and waiting for input${suffix(countOtherAttention(sessionIdFrom(ctx)))}`,
			icon: "task-complete",
			urgency: "normal",
			transient: true,
		});
		if (soundEnabled) playSound("finished");
	});
}
