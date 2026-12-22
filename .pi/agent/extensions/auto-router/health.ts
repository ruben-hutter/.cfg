// Circuit breaker for the auto-router: what a failed request says about its
// cause, whom to blame, and how long to route around them.

/** A physical model, by provider and id. */
export type Target = { provider: string; id: string };

export const modelKey = (target: Target): string => `${target.provider}/${target.id}`;

export type FailureKind = "auth" | "quota" | "unreachable" | "overloaded" | "gone" | "request" | "overflow";

/**
 * Why a request failed and whom to blame. `provider`: every model on it is
 * affected, so all of them are skipped; `model`: only this deployment;
 * `none`: the request's own fault, so nothing is penalized.
 */
export interface Failure {
    kind: FailureKind;
    scope: "provider" | "model" | "none";
    /** Short cause for notices: "connect timeout", "HTTP 429", ... */
    detail: string;
}

// pi renders HTTP failures as `401: <body>`, `<prefix> (401): <message>`,
// `502 <html>…` or `POST …/systemone returned 429`. The status is only
// trusted in these shapes: a number elsewhere (a token count, a byte size)
// means something else. Only a leading number may be a bare status, and only
// in the 4xx/5xx range.
const STATUS = /(?:^\s*([45]\d\d)(?!\d)|\(\s*(\d{3})\s*\)|\b(?:returned|HTTP|status(?:\s+code)?|error|code)\s*:?[\s(]*(\d{3})\b(?!\d))/i;

const OVERFLOW =
    /maximum context|context (?:length|window)|context_length|too many tokens|token limit|prompt is too long|please reduce|exceed\w*\s+(?:the\s+)?(?:context|token|model|input|maximum)/i;
const AUTH =
    /authentication_error|invalid access token|invalid api[_ ]key|invalid (?:authentication|authorization|token)|token (?:expired|revoked)|(?:api[_ ])?key (?:expired|revoked|invalid)|\bunauthorized\b|permission denied/i;
const QUOTA = /insufficient_quota|out of budget|quota exceeded|usage limit|insufficient balance|\bbalance\b|\bbilling\b|credits? (?:exhausted|depleted|run out)/i;
const CONNECT_TIMEOUT = /connect timeout|UND_ERR_CONNECT_TIMEOUT/i;
const DNS = /ENOTFOUND|EAI_AGAIN|getaddrinfo/i;
const UNREACHABLE =
    /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ECONNRESET|UND_ERR_SOCKET|other side closed|socket hang up|UND_ERR_TLS|certificate|self[- ]signed|UNABLE_TO_VERIFY|ERR_TLS|fetch failed|network error/i;
const TIMEOUT = /ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|timed out/i;
const RATE_LIMIT = /rate.?limit|too many requests|throttl/i;
const GONE = /\b(?:404|410)\b|not found|does not exist|no provider found|(?:is|are) not available|unknown model|no longer available|decommissioned|retired/i;
const OVERLOADED =
    /overloaded|server_busy|servers are currently busy|high demand|at capacity|admission ceiling|temporarily unavailable|server.?error|internal.?error|bad gateway|service unavailable|upstream|stream was interrupted|api_error/i;

function fromStatus(status: number, message: string): Failure {
    if (status === 401 || status === 403) return { kind: "auth", scope: "provider", detail: `HTTP ${status}` };
    if (status === 402) return { kind: "quota", scope: "provider", detail: "HTTP 402" };
    if (status === 404 || status === 410) return { kind: "gone", scope: "model", detail: `HTTP ${status}` };
    if (status === 429) return { kind: "overloaded", scope: "model", detail: "HTTP 429" };
    // 500 is often one model choking on a prompt; gateway errors are the host's.
    if (status === 500) return { kind: "overloaded", scope: "model", detail: "HTTP 500" };
    if (status === 408 || status >= 500) return { kind: "overloaded", scope: "provider", detail: `HTTP ${status}` };
    if (OVERFLOW.test(message)) return { kind: "overflow", scope: "none", detail: "context overflow" };
    return { kind: "request", scope: "none", detail: `HTTP ${status}` };
}

/** Turn a provider's error message into a failure. */
export function classifyFailure(message: string | undefined): Failure {
    const text = message ?? "";
    const matched = STATUS.exec(text);
    const status = matched ? Number(matched[1] ?? matched[2] ?? matched[3]) : undefined;
    if (status !== undefined && status >= 400 && status < 600) return fromStatus(status, text);
    if (OVERFLOW.test(text)) return { kind: "overflow", scope: "none", detail: "context overflow" };
    if (AUTH.test(text)) return { kind: "auth", scope: "provider", detail: "key rejected" };
    if (QUOTA.test(text)) return { kind: "quota", scope: "provider", detail: "quota or balance exhausted" };
    if (CONNECT_TIMEOUT.test(text)) return { kind: "unreachable", scope: "provider", detail: "connect timeout" };
    if (DNS.test(text)) return { kind: "unreachable", scope: "provider", detail: "DNS failure" };
    if (UNREACHABLE.test(text)) return { kind: "unreachable", scope: "provider", detail: "connection lost" };
    if (TIMEOUT.test(text)) return { kind: "overloaded", scope: "provider", detail: "no response (timeout)" };
    if (RATE_LIMIT.test(text)) return { kind: "overloaded", scope: "model", detail: "rate limited" };
    if (GONE.test(text)) return { kind: "gone", scope: "model", detail: "model not found" };
    if (OVERLOADED.test(text)) return { kind: "overloaded", scope: "provider", detail: "overloaded" };
    return { kind: "request", scope: "none", detail: "request rejected" };
}

export type MarkKind = FailureKind | "avoid";

export interface Mark {
    kind: MarkKind;
    scope: "provider" | "model";
    detail: string;
    /** Failures in a row since the provider last answered; drives the backoff. */
    streak: number;
    since: number;
    until: number;
    /** Set by `/route`: survives successes until `recheck()`. */
    pinned: boolean;
}

/** Pause per kind. `backoff` doubles the pause with every failure since the last success, up to `cap`. */
const PAUSE: Record<MarkKind, { base: number; cap: number; backoff: boolean }> = {
    // A dead key or an empty balance needs a human; pi also caches the
    // resolved key per process, so retrying sooner cannot help.
    auth: { base: 15 * 60_000, cap: 15 * 60_000, backoff: false },
    quota: { base: 15 * 60_000, cap: 15 * 60_000, backoff: false },
    // Outages and VPN blips are usually short: probe again soon, but less
    // often the longer it lasts.
    unreachable: { base: 30_000, cap: 10 * 60_000, backoff: true },
    overloaded: { base: 30_000, cap: 5 * 60_000, backoff: true },
    gone: { base: 10 * 60_000, cap: 10 * 60_000, backoff: false },
    request: { base: 0, cap: 0, backoff: false },
    overflow: { base: 0, cap: 0, backoff: false },
    avoid: { base: Number.POSITIVE_INFINITY, cap: Number.POSITIVE_INFINITY, backoff: false },
};

export interface DownProvider {
    provider: string;
    kind: MarkKind;
    detail: string;
    streak: number;
    remainingMs: number;
    pinned: boolean;
}

/** A change worth telling the user about. */
export type Transition =
    | { type: "down"; provider: string; target: Target; mark: Mark }
    | { type: "up"; provider: string };

const live = (mark: Mark | undefined, now: number): Mark | undefined => (mark && now < mark.until ? mark : undefined);

export class CircuitBreaker {
    readonly #now: () => number;
    readonly #providers = new Map<string, Mark>();
    readonly #models = new Map<string, Mark>();
    /** Providers that went down and have not answered since. */
    readonly #suspect = new Set<string>();

    /** `now` is injectable so tests can move time; production uses the wall clock. */
    constructor(now: () => number = Date.now) {
        this.#now = now;
    }

    /**
     * Blame the provider or the model for a failure and pause it. Reports
     * when a provider goes down or the cause changes while it is down.
     */
    recordFailure(target: Target, failure: Failure): Transition | undefined {
        const now = this.#now();
        if (failure.scope === "none") return undefined;
        // Avoided on purpose: a failure is no news and must not lift the pin.
        if (live(this.#providers.get(target.provider), now)?.pinned) return undefined;
        const byProvider = failure.scope === "provider";
        const map = byProvider ? this.#providers : this.#models;
        const key = byProvider ? target.provider : modelKey(target);
        // A mark outlives its pause until a success clears it: the router only
        // sends to a provider once its pause is over, so counting from the last
        // pause would make the backoff unreachable for a flapping host.
        const remembered = map.get(key);
        const prev = live(remembered, now);
        const streak = remembered ? remembered.streak + 1 : 1;
        const { base, cap, backoff } = PAUSE[failure.kind];
        const mark: Mark = {
            kind: failure.kind,
            scope: failure.scope,
            detail: failure.detail,
            streak,
            since: prev?.since ?? now,
            until: now + (backoff ? Math.min(cap, base * 2 ** (streak - 1)) : base),
            pinned: false,
        };
        map.set(key, mark);
        if (byProvider) this.#suspect.add(target.provider);
        // A model failing while its provider is already paused is not news.
        if (!byProvider && live(this.#providers.get(target.provider), now)) return undefined;
        return prev?.kind === failure.kind ? undefined : { type: "down", provider: target.provider, target, mark };
    }

    /**
     * A model on the provider answered: the provider is healthy again. Reports
     * it when the provider had gone down, even if its pause had already
     * expired by then — the router never sends to a paused provider, so this
     * first answer is the only proof that it is back. Pinned marks stay.
     */
    recordSuccess(target: Target): Transition | undefined {
        this.#models.delete(modelKey(target));
        const mark = this.#providers.get(target.provider);
        if (mark?.pinned) return undefined;
        // Whether its pause is still running or merely remembered: an answer
        // starts the failure series over.
        this.#providers.delete(target.provider);
        return this.#suspect.delete(target.provider) ? { type: "up", provider: target.provider } : undefined;
    }

    isAvailable(target: Target): boolean {
        return this.pause(target) === undefined;
    }

    /** The breaker's clock, for showing how long a pause lasts. */
    now(): number {
        return this.#now();
    }

    /** The pause that makes `target` unavailable, if any. */
    pause(target: Target): Mark | undefined {
        const now = this.#now();
        return live(this.#providers.get(target.provider), now) ?? live(this.#models.get(modelKey(target)), now);
    }

    /** Route around `provider` for the rest of the session, whatever its requests report. */
    avoid(provider: string): Transition | undefined {
        const now = this.#now();
        if (live(this.#providers.get(provider), now)?.pinned) return undefined;
        const mark: Mark = { kind: "avoid", scope: "provider", detail: "avoided this session", streak: 0, since: now, until: Number.POSITIVE_INFINITY, pinned: true };
        this.#providers.set(provider, mark);
        return { type: "down", provider, target: { provider, id: "" }, mark };
    }

    /** Forget everything bad about `provider`: the next request tries it again, and its answer is expected. */
    recheck(provider: string): Transition | undefined {
        for (const key of [...this.#models.keys()]) {
            if (key.startsWith(`${provider}/`)) this.#models.delete(key);
        }
        this.#suspect.delete(provider);
        return this.#providers.delete(provider) ? { type: "up", provider } : undefined;
    }

    /** Providers that are paused right now. An expired mark is skipped, not dropped: it still counts towards the backoff. */
    down(): DownProvider[] {
        const now = this.#now();
        const result: DownProvider[] = [];
        for (const [provider, mark] of this.#providers) {
            if (!live(mark, now)) continue;
            result.push({ provider, kind: mark.kind, detail: mark.detail, streak: mark.streak, remainingMs: mark.until - now, pinned: mark.pinned });
        }
        return result.sort((a, b) => a.provider.localeCompare(b.provider));
    }
}
