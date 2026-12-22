// The judge: one structured call that sorts a prompt into a task category
// and says how reasoning-bound it is.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifyFailure, type CircuitBreaker, type Failure, type Target } from "./health.ts";
import { FHNW } from "./table.ts";

export type Category = "SIMPLE" | "COMPLEX" | "CODE" | "CYBERSEC";

/** The judge's answer: what kind of task, and how reasoning-bound it is. */
export type Verdict = { category: Category; reasoningHeavy: boolean };

/** A verdict together with the classifier that produced it and how long that took. */
export interface Answer {
    verdict: Verdict;
    judge: Target;
    ms: number;
}

const OPENROUTER = "openrouter";

const JUDGE_MAX_CHARS = 16_000;
const JUDGE_TIMEOUT_MS = 8_000;

/** A judge that hit our deadline: paused like an overloaded one. */
const SLOW: Failure = { kind: "overloaded", scope: "model", detail: "timeout" };

// Free decision models only: sorting a prompt must never cost money.
//
// Measured on 2026-12-17 with the router's own question on 16 labelled
// prompts: the OpenRouter deciders answered in ~0.2 s, d3-ultra on FHNW in
// ~7 s (and rate-limits under a burst). perplexity/pplx-decider-v1.3 sent
// every prompt to the same model as d3-ultra did. So: that one first, then a
// different vendor, then a different provider — an outage or a rate limit on
// one free tier does not take the next one down with it.
export const JUDGES: readonly Target[] = [
    { provider: OPENROUTER, id: "perplexity/pplx-decider-v1.3:free" },
    { provider: OPENROUTER, id: "nvidia/nemotron-3.5-decision-8b:free" },
    { provider: FHNW, id: "d3-ultra" },
];

/** Whether the catalog lists a model at no charge. An unknown price does not count as free. */
export function isFree(model: { cost?: { input?: number; output?: number } }): boolean {
    return model.cost?.input === 0 && model.cost?.output === 0;
}

/** What /route shows for a judge. */
export function judgeState(ctx: ExtensionContext, judge: Target): "ok" | "gone" | "not free" {
    const model = ctx.modelRegistry.findOfType("classifier", judge.provider, judge.id);
    return !model ? "gone" : isFree(model) ? "ok" : "not free";
}

const CATEGORIES: readonly Category[] = ["SIMPLE", "COMPLEX", "CODE", "CYBERSEC"];
const isCategory = (value: string): value is Category => (CATEGORIES as readonly string[]).includes(value);

export type Judge = (prompt: string, ctx: ExtensionContext, health: CircuitBreaker, signal: AbortSignal | undefined) => Promise<Answer | undefined>;

/** The first judge that is healthy and answers; undefined when none does. Each gets `timeoutMs`. */
export function createJudge(timeoutMs = JUDGE_TIMEOUT_MS): Judge {
    return async function judge(prompt, ctx, health, signal) {
        for (const target of JUDGES) {
            if (!health.isAvailable(target)) continue;
            const started = Date.now();
            const verdict = await ask(target, prompt, ctx, health, signal, timeoutMs);
            if (verdict) return { verdict, judge: target, ms: Date.now() - started };
        }
        return undefined;
    };
}

export const judge: Judge = createJudge();

export const QUESTIONS = {
    task: {
        type: "choice" as const,
        instructions:
            "Classify the task in `prompt` so the best-suited model can handle it. " +
            "CYBERSEC beats every other category. CODE beats SIMPLE and COMPLEX " +
            "when the primary deliverable is code; otherwise COMPLEX beats SIMPLE " +
            "when the work is demanding.",
        criteria: {
            SIMPLE: "Quick non-coding questions, explanations, running commands, rephrasing, or wording-only changes to messages, comments, and docs.",
            COMPLEX: "Demanding non-coding work such as research, analysis, design, architecture, or anything with non-obvious failure modes.",
            CODE: "Working code or a code change is the primary deliverable: implementation, refactoring, tests, routine fixes, or review of concrete code, whether one file or many.",
            CYBERSEC:
                "Offensive or defensive security work: exploits, malware, pentesting, red teaming, CTFs, reverse engineering, credential or hash attacks, network attacks, evasion, or anything a safety-aligned model might refuse.",
        },
    },
    reasoning: {
        type: "bool" as const,
        instructions:
            "Does success in `prompt` hinge on deep reasoning — subtle logic, algorithm design, proofs, or hard multi-step debugging — rather than straightforward edits and tool use?",
        criteria: {
            true: "Deep multi-step reasoning is central to getting this right.",
            false: "Straightforward execution and edits suffice.",
        },
    },
};

async function ask(
    judgeModel: Target,
    prompt: string,
    ctx: ExtensionContext,
    health: CircuitBreaker,
    signal: AbortSignal | undefined,
    timeoutMs: number,
): Promise<Verdict | undefined> {
    const model = ctx.modelRegistry.findOfType("classifier", judgeModel.provider, judgeModel.id);
    if (!model || !isFree(model)) return undefined;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const forward = () => controller.abort();
    signal?.addEventListener("abort", forward);
    try {
        const result = await ctx.modelRegistry.classify(
            model,
            { state: { prompt: prompt.slice(0, JUDGE_MAX_CHARS) }, questions: QUESTIONS },
            { signal: controller.signal },
        );
        if (result.stopReason !== "stop") {
            if (signal?.aborted) return undefined; // the request was cancelled: not the judge's fault
            // classify() reports our own deadline as an aborted result, not as a throw.
            health.recordFailure(judgeModel, controller.signal.aborted ? SLOW : classifyFailure(result.errorMessage));
            return undefined;
        }
        const answer = result.answers.task;
        const category: Category | undefined = answer.type === "choice" && isCategory(answer.choice) ? answer.choice : undefined;
        if (!category) return undefined;
        const reasoning = result.answers.reasoning as typeof result.answers.reasoning | undefined; // a degenerate reply may omit it
        return {
            category,
            // Missing bool answer (a degenerate reply): prefer the reasoning
            // model — a conservative Kimi pick beats a wrong downgrade to a
            // thinking-less model.
            reasoningHeavy: reasoning?.type === "bool" ? reasoning.probability >= 0.5 : true,
        };
    } catch (error) {
        // Our own timeout aborts `controller` while the request's signal is
        // still live: the judge is too slow, which is its problem.
        const timedOut = controller.signal.aborted && !signal?.aborted;
        health.recordFailure(judgeModel, timedOut ? SLOW : classifyFailure(error instanceof Error ? error.message : undefined));
        return undefined;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", forward);
    }
}
