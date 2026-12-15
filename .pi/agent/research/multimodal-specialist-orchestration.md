# Multimodal-specialist LLM orchestration

**Scope:** Established control-flow patterns and their fit for a vision/multimodal specialist, using primary sources only. Checked 2026-11-27. OpenAI's pages are live, unversioned documentation; AutoGen's `/stable/` pages can move; pi findings are fixed to installed **1.6.1**. The final section is design analysis, not vendor claims or an implementation proposal.

## 1. Pattern comparison

### Manager agent with specialists as tools

OpenAI defines this as a manager retaining conversation control and calling specialists through `Agent.as_tool()`; it is appropriate when the manager must combine specialist outputs and own the final response. A specialist handles a bounded subtask rather than taking over the user-facing exchange. [O1][O2]

Important boundaries:

- The nested run's conversation state is **not inherited automatically**. OpenAI's default `Agent.as_tool()` input is one string field (`{"input": "..."}`), although structured parameters and an `input_builder` can customize the nested input. [O2]
- Thus “agent as a tool” does **not** itself guarantee that raw attached images reach the specialist. Media and history need an explicit transport contract.
- The manager can validate, reconcile, or discard specialist output before answering, but that extra synthesis step also means extra model-mediated latency and a place for routing or summarization errors.

### Handoff

OpenAI's triage handoff routes the conversation to a specialist, which becomes the active agent for the **rest of the current turn** and can respond directly. Choose this when routing and specialist ownership—not manager narration/synthesis—are the goal. Handoffs are also represented to the LLM as tools; “tool versus handoff” therefore describes control semantics, not two mutually exclusive wire formats. [O1][O3]

By default, the receiving agent sees the prior conversation history; `input_filter` and related history controls can change that. [O3] For multimodal work, verify actual image preservation and model support rather than inferring either from “history.” Broad history forwarding also has privacy, token-cost, and irrelevant-context consequences. A handoff is a poor conceptual match when the primary agent must always integrate the specialist's observations into its own answer.

### Deterministic chained preprocessing

OpenAI explicitly distinguishes code orchestration from LLM-selected orchestration and names the pattern of **chaining agents by transforming one agent's output into the next agent's input**. Code-controlled flow is more deterministic and predictable in speed, cost, and performance; structured outputs can drive code-level routing. [O4]

For an image captioner/OCR/layout specialist that must run whenever images arrive, this gives the clearest control boundary:

`raw prompt + images → fixed specialist stage(s) → validated derived context → primary agent`

“Deterministic” applies to **stage selection and order**, not to the correctness or reproducibility of generated descriptions. Fail closed or mark degraded results explicitly, validate intermediate schemas, and label specialist statements as derived observations rather than ground truth. Preserve original images downstream when exact visual adjudication may be required; textual compression is lossy, while sending both images and verbose derivatives increases context/cost.

### Related dynamic alternative: AutoGen `SelectorGroupChat`

AutoGen's `SelectorGroupChat` uses a model to select the next speaker from named/described participants after each message, then broadcasts that participant's response to all others and checks termination. Shared team/participant context persists across tasks until `reset()`. [M1] This is neither a nested manager-tool call nor a single OpenAI-style transfer of active-agent ownership; it is iterative, shared-context speaker selection.

It suits genuinely collaborative, open-ended multi-agent dialogue. It is unnecessarily indirect for a fixed one-way image-preprocessing dependency. Microsoft supports `selector_func` for state-based overrides and `candidate_func` to constrain model-selected candidates, allowing hybrid deterministic/dynamic routing. [M2] The API reference warns that without a termination condition the chat runs indefinitely, and `max_turns` also defaults to no limit. [M3] Its selector prompt documents `{history}` as formatted names/message content; the cited pages do not establish raw-image fidelity for the selector model itself, so do not equate “shared context” with selector vision.

## 2. Verified pi 1.6.1 capabilities and limits

Local citation abbreviations:

- `PI/` = `/home/ruben/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-coding-agent/`
- `SUB` = `/home/ruben/.pi/agent/extensions/subagent/index.ts`, which is a symlink to `PI/examples/extensions/subagent/index.ts` in this installation.

1. **`input` can transform raw text and images.** It runs after extension-command dispatch but before skill/template expansion; `event.text` and `event.images` are exposed, and `transform` can modify both. Transforms chain. (`PI/docs/extensions.md:1112-1159`; `PI/dist/core/extensions/types.d.ts:938-957`.) The runner awaits each handler and carries forward both values (`PI/dist/core/extensions/runner.js:1215-1249`). Omitting `images` in a transform preserves the current images (`runner.js:1232-1235`). Commands can bypass this hook entirely (`docs/extensions.md:1114-1121`).

2. **`before_agent_start` can inject a persistent model-visible message.** It runs after input handling/expansion and exposes `prompt` plus `images` for user-initiated runs. Its returned `message` is explicitly “stored in session, sent to LLM”; it also works for custom-triggered runs, so `messageType` matters. (`PI/docs/extensions.md:615-655`; result type at `PI/dist/core/extensions/types.d.ts:1153-1156`.) This is durable transcript context, not a transient per-request annotation; avoid stale or duplicate specialist injections.

3. **Both direct model calls and LLM-callable extension tools exist.** `ctx.modelRegistry.complete(model, context, options)` returns the final assistant message and uses configured providers/request-time authentication (`PI/docs/extensions.md:1216-1228`; declaration at `PI/dist/core/model-registry.d.ts:36-40`). `pi.registerTool()` registers a custom tool callable by the LLM (`PI/docs/extensions.md:1582-1590,2180-2186`). A pi `Context` permits `UserMessage` content arrays containing `ImageContent` (`PI/../pi-ai/dist/types.d.ts:276-280,380-383,568-572`). Actual image support still depends on the selected model/provider.

   **Do not conflate these primitives:** `complete` is implemented as `this.stream(...).result()` (`PI/dist/core/model-runtime.js:497-506`), not as the separate-pi subagent runner. Its existence does not by itself establish a nested agent tool-execution loop, manager history inheritance, or handoff semantics.

4. **The installed subagent starts a separate pi process with a text task; it has no raw-image forwarding path.** It advertises isolated processes (`SUB:1-12`), constructs `--mode json -p --no-session`, and appends only ``Task: ${task}`` as the prompt (`SUB:389-396,421-434`), then spawns with stdin ignored (`SUB:497-502`). Its single/parallel/chain schemas accept strings and optional cwd/settings but no image field (`SUB:580-607`). Chain mode interpolates the preceding child's **final text output** into `{previous}` (`SUB:707-755`). Therefore raw attached images and parent history are not forwarded by this mechanism. A text path that a child independently opens with tools would be an indirect, different contract—not raw image forwarding.

   Existing `subagent`/`chain` is manager-tool behavior: control returns to the parent with output. Although chain order is fixed **after invocation**, the manager LLM still chooses whether to call the tool and supplies the chain; that is not unconditional deterministic input preprocessing.

## 3. Architecture comparison takeaways

- **Always required visual preprocessing:** deterministic chained preprocessing best matches the dependency because the primary LLM need not discover or choose the specialist. Pi's `input` and `before_agent_start` hooks cover transformation and persistent injection respectively; their different timing and persistence should be deliberate.
- **Occasional, task-dependent specialist help with one final synthesizer:** manager-as-tools fits best conceptually. Pi has the tool-registration surface, but the current subagent is insufficient for direct raw-image delegation without a separate explicit media path.
- **Specialist should directly own the remainder of the user interaction:** handoff fits; do not mistake a nested subagent result for this control transfer. Define history/image filtering and final-answer ownership explicitly.
- **Multiple specialists must iteratively deliberate in shared context:** `SelectorGroupChat` is the relevant reference, with hard termination and preferably constrained selection. It adds routing turns and shared-history exposure rather than eliminating them.

Across all patterns, test three independent properties: **route chosen correctly**, **pixels/media preserved where required**, and **derived observations represented with provenance and failure/confidence boundaries**. Also design for cancellation/timeouts and hook failure: pi's input runner reports handler errors and continues dispatch (`PI/dist/core/extensions/runner.js:1237-1244`), so an exception is not automatically a fail-closed preprocessing pipeline.

## Primary-source URLs

- **[O1]** OpenAI Agents SDK, [Agent orchestration — core SDK patterns](https://openai.github.io/openai-agents-python/multi_agent/#core-sdk-patterns).
- **[O2]** OpenAI Agents SDK, [Agents as tools](https://openai.github.io/openai-agents-python/tools/#agents-as-tools), including [customizing state](https://openai.github.io/openai-agents-python/tools/#customizing-tool-agents) and [structured input](https://openai.github.io/openai-agents-python/tools/#structured-input-for-tool-agents).
- **[O3]** OpenAI Agents SDK, [Handoffs](https://openai.github.io/openai-agents-python/handoffs/) and [input filters/history](https://openai.github.io/openai-agents-python/handoffs/#input-filters).
- **[O4]** OpenAI Agents SDK, [Orchestrating via code](https://openai.github.io/openai-agents-python/multi_agent/#orchestrating-via-code).
- **[M1]** Microsoft AutoGen, [`SelectorGroupChat`: how it works](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html#how-does-it-work).
- **[M2]** Microsoft AutoGen, [selector prompt](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html#selector-prompt), [custom selector](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html#custom-selector-function), and [candidate function](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html#custom-candidate-function).
- **[M3]** Microsoft AutoGen API reference, [`SelectorGroupChat` parameters, termination, and retries](https://microsoft.github.io/autogen/stable/reference/python/autogen_agentchat.teams.html#autogen_agentchat.teams.SelectorGroupChat).
