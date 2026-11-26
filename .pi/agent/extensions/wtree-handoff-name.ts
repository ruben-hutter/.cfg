// Name the session that hands off work to a wtree feature worktree.
//
// When an agent inside tmux runs `wtree feature <name> <brief>`, the work
// moves to a new tmux window and this session goes idle until the user comes
// back for `/feature-worktree finish <name>`. This extension names that
// session after the feature as soon as the `wtree feature` call succeeds, so
// it is findable in the session picker without anyone doing it by hand.
//
// Rules:
// - Only inside tmux ($TMUX in pi's environment): outside tmux the same
//   session does the work itself, so no handoff name applies.
// - Only on success: a failed `wtree feature` leaves the session unnamed so
//   the retry (or the fallback) can still name it.
// - Only bash tool calls from this session are observed; a `wtree feature`
//   typed in a raw terminal is not (that pi-less session never waits).
// - Several handoffs from one session: the last successful feature wins.
//
// Feed back via /name if the automatic name needs adjusting; a manual /name
// before the handoff is simply overwritten by it.

import {
	isToolCallEventType,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const WTREE_FEATURE_RE = /(?:^|[^\w-])wtree\s+feature\s+(['"]?)([\w][\w.-]*)\1/i;

export default function (pi: ExtensionAPI) {
	// toolCallId -> feature name; set on tool_call, resolved on
	// tool_execution_end (which fires for every finalized call, blocked and
	// aborted ones included, so entries never linger).
	const pending = new Map<string, string>();

	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("bash", event)) return;
		if (!process.env.TMUX) return;

		const name = WTREE_FEATURE_RE.exec(event.input.command ?? "")?.[2];
		if (name) pending.set(event.toolCallId, name);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const name = pending.get(event.toolCallId);
		if (!name) return;
		pending.delete(event.toolCallId);
		if (event.isError) return;

		pi.setSessionName(name);
		if (ctx.hasUI) {
			ctx.ui.notify(`Session named "${name}" for the finish step`, "info");
		}
	});
}
