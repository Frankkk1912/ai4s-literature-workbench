import { setTimeout as sleepFor } from 'node:timers/promises';
import { FulltextError } from '../errors.js';

/**
 * Conservative default rate-limit policy for outbound OA requests.
 *
 * - `minIntervalMs`: requests to the same host are serialized and spaced by at
 *   least this many milliseconds.
 * - `hourlyCapPerHost` / `dailyCapPerHost`: per-host request caps.
 * - `hourlyCapTotal` / `dailyCapTotal`: caps for ALL outbound requests from
 *   this process (per-IP protection; publisher CDN blocks are per IP, not per
 *   host).
 * - `blockedHostCooldownMs`: after HTTP 403/429 a host is skipped for this
 *   long without any further request.
 */
export interface RateLimitPolicy {
  minIntervalMs: number;
  hourlyCapPerHost: number;
  dailyCapPerHost: number;
  hourlyCapTotal: number;
  dailyCapTotal: number;
  blockedHostCooldownMs: number;
}

export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = {
  minIntervalMs: 1500,
  hourlyCapPerHost: 60,
  dailyCapPerHost: 300,
  hourlyCapTotal: 120,
  dailyCapTotal: 600,
  blockedHostCooldownMs: 15 * 60 * 1000,
};

export interface HostRateLimiterOptions {
  policy?: Partial<RateLimitPolicy>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface HostState {
  chain: Promise<unknown>;
  lastStart: number;
  requests: number[];
  blockedUntil: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Serializes outbound requests per host with a minimum interval, enforces
 * per-host and total hourly/daily caps, and cools down hosts that returned
 * HTTP 403/429. A blocked or capped host never disables another host: each
 * host keeps its own state, and only the offending host is skipped.
 */
export class HostRateLimiter {
  readonly policy: RateLimitPolicy;
  private readonly hosts = new Map<string, HostState>();
  private readonly totalRequests: number[] = [];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly warnings: string[] = [];

  constructor(options: HostRateLimiterOptions = {}) {
    this.policy = { ...DEFAULT_RATE_LIMIT_POLICY, ...options.policy };
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms: number) => sleepFor(ms));
  }

  /** Rate-limit warnings since the last drain, oldest first. */
  drainWarnings(): string[] {
    return this.warnings.splice(0, this.warnings.length);
  }

  /** Marks a host as blocked (HTTP 403/429) for the cooldown window. */
  reportBlocked(host: string, message?: string): void {
    const state = this.stateOf(host);
    state.blockedUntil = this.now() + this.policy.blockedHostCooldownMs;
    const warning = message ?? `Host ${host} returned HTTP 403/429; backing off from this host for ${Math.floor(this.policy.blockedHostCooldownMs / 60000)} minutes.`;
    if (!this.warnings.includes(warning)) this.warnings.push(warning);
  }

  /**
   * Runs `task` for `host` under the per-host interval and the per-host and
   * total caps. Tasks for one host never overlap; different hosts still run
   * concurrently (their spacing is enforced per host).
   */
  async run<T>(host: string, task: () => Promise<T>): Promise<T> {
    const state = this.stateOf(host);
    const run = state.chain.then(async () => {
      const blocked = state.blockedUntil - this.now();
      if (blocked > 0) {
        throw new FulltextError('RATE_LIMITED', `Host ${host} is paused after an earlier HTTP 403/429; skipping it for ${Math.ceil(blocked / 60000)} more minute(s).`);
      }
      await this.enforceSpacing(state);
      this.charge(host, state);
      return task();
    });
    // Keep the chain alive even when a task rejects, so one failed request
    // cannot wedge serialization for the rest of the job.
    state.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private stateOf(host: string): HostState {
    let state = this.hosts.get(host);
    if (!state) {
      state = { chain: Promise.resolve(), lastStart: -Infinity, requests: [], blockedUntil: 0 };
      this.hosts.set(host, state);
    }
    return state;
  }

  private async enforceSpacing(state: HostState): Promise<void> {
    const wait = state.lastStart + this.policy.minIntervalMs - this.now();
    if (wait > 0) await this.sleep(wait);
    state.lastStart = this.now();
  }

  private charge(host: string, state: HostState): void {
    const timestamp = this.now();
    this.prune(timestamp);
    // Caps are checked against requests that were actually sent; a refused
    // (capped) request is never recorded, so it does not consume budget.
    const hourlyHost = state.requests.filter((entry) => timestamp - entry < HOUR_MS).length;
    if (hourlyHost >= this.policy.hourlyCapPerHost) {
      const message = `Host ${host} reached its ${this.policy.hourlyCapPerHost} requests/hour cap; skipping further requests to this host until the window resets.`;
      if (!this.warnings.includes(message)) this.warnings.push(message);
      throw new FulltextError('RATE_LIMITED', message);
    }
    const dailyHost = state.requests.filter((entry) => timestamp - entry < DAY_MS).length;
    if (dailyHost >= this.policy.dailyCapPerHost) {
      const message = `Host ${host} reached its ${this.policy.dailyCapPerHost} requests/day cap; skipping further requests to this host until the window resets.`;
      if (!this.warnings.includes(message)) this.warnings.push(message);
      throw new FulltextError('RATE_LIMITED', message);
    }
    const hourlyTotal = this.totalRequests.filter((entry) => timestamp - entry < HOUR_MS).length;
    if (hourlyTotal >= this.policy.hourlyCapTotal) {
      const message = `This workstation reached the workbench-wide ${this.policy.hourlyCapTotal} outbound requests/hour cap; remaining OA lookups are deferred to protect this network address.`;
      if (!this.warnings.includes(message)) this.warnings.push(message);
      throw new FulltextError('RATE_LIMITED', message);
    }
    const dailyTotal = this.totalRequests.filter((entry) => timestamp - entry < DAY_MS).length;
    if (dailyTotal >= this.policy.dailyCapTotal) {
      const message = `This workstation reached the workbench-wide ${this.policy.dailyCapTotal} outbound requests/day cap; remaining OA lookups are deferred to protect this network address.`;
      if (!this.warnings.includes(message)) this.warnings.push(message);
      throw new FulltextError('RATE_LIMITED', message);
    }
    state.requests.push(timestamp);
    this.totalRequests.push(timestamp);
  }

  private prune(timestamp: number): void {
    while (this.totalRequests.length && timestamp - (this.totalRequests[0] as number) >= DAY_MS) this.totalRequests.shift();
    for (const state of this.hosts.values()) {
      while (state.requests.length && timestamp - (state.requests[0] as number) >= DAY_MS) state.requests.shift();
    }
  }
}
