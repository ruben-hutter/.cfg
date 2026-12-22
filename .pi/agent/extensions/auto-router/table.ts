// The routing table: which models each kind of task prefers, in order.
//
// This file is the documentation of the router. `/route` prints it with live
// health, so it cannot drift from what the code does.
//
// FHNW rotates its deployments, so a candidate may name a model by prefix or
// suffix instead of by exact id.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { Target } from "./health.ts";

/** The router virtual model's own namespace. No physical provider uses this id, so `router/auto` is always listed. */
export const ROUTER = "router";
export const ZAI = "zai";
export const FHNW = "fhnw-cybersec";
export const SWISSAI = "swissai";

const FLASH = "glm-5.3-flash"; // zai: cheap, fast, multimodal
const BIG = "glm-5.3"; // zai: strong, 1M context
const VISION_BIG = "glm-5.4"; // zai: stronger multimodal model for demanding image work
const KIMI = "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro"; // swissai: free flagship, always thinks
const KIMI_MXFP4 = "RCP-AIaaS/moonshotai/Kimi-K3.1-Pro-mxfp4"; // quantized twin
const CODING_DEEPSEEK = "RCP-AIaaS/deepseek-ai/DeepSeek-V4.1-Flash-1214"; // swissai: non-abliterated coding specialist
const CODING_DEEPSEEK_ALT = "CSCS-Inference/deepseek-ai/DeepSeek-V4.1-Flash-1214"; // alternate deployment

export type Tier =
    | "DIRECT" // compaction summaries and other requests outside the agent loop
    | "OVERFLOW" // a context overflow: to the largest window
    | "SIMPLE"
    | "NO_JUDGE" // no classifier answered
    | "IMAGE_QUICK"
    | "IMAGE_DEMANDING" // COMPLEX or CODE work on an image
    | "CYBERSEC" // offensive or defensive security work
    | "COMPLEX"
    | "CODE" // straightforward coding
    | "CODE_REASONING"; // coding that hinges on deep reasoning

export interface Candidate {
    provider: string;
    /** Exact model id, or the prefix/suffix to match when `match` is set. */
    id: string;
    match?: "prefix" | "suffix";
}

const exact = (provider: string, id: string): Candidate => ({ provider, id });
const prefix = (provider: string, id: string): Candidate => ({ provider, id, match: "prefix" });

/** Kimi first; zai when SwissAI is down. Shared by the tiers that want a reasoner. */
const KIMI_FIRST: readonly Candidate[] = [exact(SWISSAI, KIMI), exact(SWISSAI, KIMI_MXFP4), exact(ZAI, BIG), exact(ZAI, FLASH)];

export const TIERS: Record<Tier, readonly Candidate[]> = {
    DIRECT: [exact(ZAI, FLASH)],
    OVERFLOW: [exact(ZAI, BIG), exact(ZAI, FLASH)],
    // The small free FHNW model is nemochonk-nano (multimodal, uncensored); the
    // abliterated deepseek is the FHNW cybersec model.
    SIMPLE: [exact(ZAI, FLASH), prefix(FHNW, "nemochonk-nano"), exact(ZAI, BIG)],
    NO_JUDGE: [exact(ZAI, FLASH), exact(ZAI, BIG), prefix(FHNW, "nemochonk-nano")],
    IMAGE_QUICK: [exact(ZAI, FLASH), prefix(FHNW, "nemochonk-nano")],
    IMAGE_DEMANDING: [exact(ZAI, VISION_BIG), ...KIMI_FIRST],
    CYBERSEC: [prefix(FHNW, "deepseek-v4.1-flash"), exact(ZAI, BIG)],
    COMPLEX: KIMI_FIRST,
    CODE_REASONING: KIMI_FIRST,
    CODE: [exact(SWISSAI, CODING_DEEPSEEK), exact(SWISSAI, CODING_DEEPSEEK_ALT), ...KIMI_FIRST],
};

/** Every tier's last resort: any routed zai model beats a routing failure. */
export const LAST_RESORT: readonly Candidate[] = [exact(ZAI, FLASH), exact(ZAI, BIG), exact(ZAI, VISION_BIG)];

/** The providers the router routes between. */
export const ROUTING_PROVIDERS: readonly string[] = [ZAI, SWISSAI, FHNW];

/** The models that have credentials, indexed by provider. Classifiers, image models, and virtual models never route. */
export class Catalog {
    readonly #byProvider: ReadonlyMap<string, readonly Model<Api>[]>;

    private constructor(byProvider: ReadonlyMap<string, readonly Model<Api>[]>) {
        this.#byProvider = byProvider;
    }

    static of(models: readonly Model<Api>[]): Catalog {
        const byProvider = new Map<string, Model<Api>[]>();
        for (const model of models) {
            const list = byProvider.get(model.provider) ?? [];
            list.push(model);
            byProvider.set(model.provider, list);
        }
        return new Catalog(byProvider);
    }

    /** The chat model a candidate names, or undefined when it is gone. */
    locate(candidate: Candidate): Model<Api> | undefined {
        const list = (this.#byProvider.get(candidate.provider) ?? []).filter(routable);
        const found = list.find((model) => model.id === candidate.id);
        if (found || !candidate.match) return found;
        const matches = candidate.match === "prefix" ? (id: string) => id.startsWith(candidate.id) : (id: string) => id.endsWith(candidate.id);
        return list.find((model) => matches(model.id));
    }
}

export interface Slot {
    candidate: Candidate;
    model: Model<Api>;
    /** Found through a prefix or a suffix: the deployment was rotated. */
    rotated: boolean;
}

const routable = (model: Model<Api>): boolean => model.api !== "pi-virtual" && ((model as { type?: string }).type ?? "chat") === "chat";

/** A tier's candidates that exist in the catalog, in preference order. */
export function resolve(candidates: readonly Candidate[], catalog: Catalog): Slot[] {
    const slots: Slot[] = [];
    for (const candidate of candidates) {
        const model = catalog.locate(candidate);
        if (model && !slots.some((slot) => slot.model === model)) {
            slots.push({ candidate, model, rotated: model.id !== candidate.id });
        }
    }
    return slots;
}

/** Candidates that name no catalog entry: the slots that silently fall through. */
export function missing(candidates: readonly Candidate[], catalog: Catalog): Candidate[] {
    return candidates.filter((candidate) => !catalog.locate(candidate));
}

/** `provider/<last path segment>`: short enough for a footer or a card. */
export function shortName(target: Target): string {
    return `${target.provider}/${target.id.slice(target.id.lastIndexOf("/") + 1)}`;
}
