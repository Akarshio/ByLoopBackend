import { Redis } from "@upstash/redis";
import { env } from "../config/env.js";

export type RedisHealthStatus = "disabled" | "connected" | "degraded";
export type RedisCircuitState = "closed" | "open" | "half-open";
export type RedisCircuitPermit = "allowed" | "probe" | "blocked";

export interface RedisServiceConfig {
  enabled: boolean;
  url: string;
  token: string;
  keyPrefix: string;
  circuitBreakerCooldownMs?: number;
}

export type RedisCommandClient = Pick<Redis, "ping" | "get" | "set" | "del">;
export type RedisClientFactory = (config: RedisServiceConfig) => RedisCommandClient;
type RedisLogger = (message: string) => void;

export interface RedisServiceDependencies {
  createClient?: RedisClientFactory;
  warn?: RedisLogger;
  warningIntervalMs?: number;
  now?: () => number;
}

export interface RedisExecutionResult<T> {
  available: boolean;
  value?: T;
}

/**
 * A single-process circuit breaker shared by cache and distributed rate limit
 * operations. During OPEN, Redis is not contacted. After the cooldown, exactly
 * one caller receives a HALF-OPEN probe permit; concurrent callers remain on
 * their normal MongoDB/local fallback until that probe succeeds or fails.
 */
export class RedisCircuitBreaker {
  private state: RedisCircuitState = "closed";
  private openedAt = 0;

  constructor(
    private readonly cooldownMs: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(cooldownMs) || cooldownMs < 1) {
      throw new Error("Redis circuit-breaker cooldown must be a positive number of milliseconds");
    }
  }

  getState(): RedisCircuitState {
    return this.state;
  }

  acquire(): RedisCircuitPermit {
    if (this.state === "closed") return "allowed";
    if (this.state === "half-open") return "blocked";

    if (this.now() - this.openedAt < this.cooldownMs) return "blocked";
    this.state = "half-open";
    return "probe";
  }

  recordSuccess(): void {
    this.state = "closed";
    this.openedAt = 0;
  }

  recordFailure(): void {
    this.state = "open";
    this.openedAt = this.now();
  }
}

/**
 * Optional Upstash REST service. MongoDB remains the source of truth; this
 * class deliberately fails open for cache reads/writes and never owns jobs or
 * financial state. Redis failures open a shared per-process circuit breaker.
 */
export class RedisService {
  private client: RedisCommandClient | null = null;
  private status: RedisHealthStatus;
  private readonly inFlightLoads = new Map<string, Promise<unknown>>();
  private readonly lastWarnings = new Map<string, number>();
  private readonly createClient: RedisClientFactory;
  private readonly warn: RedisLogger;
  private readonly warningIntervalMs: number;
  private readonly circuitBreaker: RedisCircuitBreaker;

  constructor(
    private readonly config: RedisServiceConfig,
    dependencies: RedisServiceDependencies = {},
  ) {
    this.status = config.enabled ? "degraded" : "disabled";
    this.createClient = dependencies.createClient ?? ((value) => new Redis({
      url: value.url,
      token: value.token,
      enableTelemetry: false,
      // Bound each REST command; OPEN circuit state avoids repeating this wait
      // for every API request during a Redis outage.
      signal: () => AbortSignal.timeout(1_500),
    }));
    this.warn = dependencies.warn ?? ((message) => console.warn(message));
    this.warningIntervalMs = dependencies.warningIntervalMs ?? 30_000;
    const configuredCooldownMs = config.circuitBreakerCooldownMs ?? env.upstashRedisCircuitBreakerCooldownMs;
    const effectiveCooldownMs = Number.isFinite(configuredCooldownMs) && configuredCooldownMs > 0
      ? configuredCooldownMs
      : 10_000;
    this.circuitBreaker = new RedisCircuitBreaker(effectiveCooldownMs, dependencies.now);
  }

  getHealthStatus(): RedisHealthStatus {
    return this.config.enabled ? this.status : "disabled";
  }

  getCircuitState(): RedisCircuitState {
    return this.circuitBreaker.getState();
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  /** Exposed only to the Upstash rate limiter; use runWithCircuit for commands. */
  getRawClient(): Redis | null {
    return this.getClientOrNull() as unknown as Redis | null;
  }

  private getClientOrNull(): RedisCommandClient | null {
    if (!this.config.enabled) return null;
    if (this.client) return this.client;
    try {
      this.client = this.createClient(this.config);
      return this.client;
    } catch {
      this.markDegraded("client_initialization");
      return null;
    }
  }

  key(key: string): string {
    const normalized = key.replace(/^:+/, "");
    return `${this.config.keyPrefix}${normalized}`;
  }

  async initialize(): Promise<void> {
    if (!this.config.enabled) {
      this.status = "disabled";
      return;
    }
    if (!this.config.url || !this.config.token) {
      throw new Error("Upstash Redis is enabled but UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required");
    }
    await this.runWithCircuit("health_check", async (client) => client.ping());
  }

  /**
   * Executes an optimization/security-support command through the same Redis
   * breaker used by cache and Upstash rate limiting. A HALF-OPEN caller first
   * performs one PING; only after it succeeds is the requested operation run.
   */
  async runWithCircuit<T>(
    operation: string,
    action: (client: RedisCommandClient) => Promise<T>,
  ): Promise<RedisExecutionResult<T>> {
    if (!this.config.enabled) return { available: false };

    const permit = this.circuitBreaker.acquire();
    if (permit === "blocked") {
      this.status = "degraded";
      return { available: false };
    }

    const client = this.getClientOrNull();
    if (!client) return { available: false };

    try {
      if (permit === "probe") await client.ping();
      const value = await action(client);
      this.markConnected();
      return { available: true, value };
    } catch {
      this.markDegraded(operation);
      return { available: false };
    }
  }

  markDegraded(operation: string): void {
    if (!this.config.enabled) return;
    this.circuitBreaker.recordFailure();
    this.status = "degraded";
    this.warnOnce(operation);
  }

  markConnected(): void {
    if (!this.config.enabled) return;
    this.circuitBreaker.recordSuccess();
    this.status = "connected";
  }

  private warnOnce(operation: string): void {
    const now = Date.now();
    const previous = this.lastWarnings.get(operation) ?? 0;
    if (now - previous < this.warningIntervalMs) return;
    this.lastWarnings.set(operation, now);
    // Do not log error objects, URLs, request headers or tokens.
    this.warn(`[REDIS] ${operation} failed; Redis is degraded and MongoDB/local fallback will be used`);
  }

  async healthCheck(): Promise<RedisHealthStatus> {
    if (!this.config.enabled) return "disabled";
    await this.runWithCircuit("health_check", async (client) => client.ping());
    return this.status;
  }

  async get<T>(key: string): Promise<T | null> {
    const result = await this.runWithCircuit("cache_get", async (client) => client.get<T>(this.key(key)));
    return result.available ? result.value ?? null : null;
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<boolean> {
    const ttl = Math.floor(ttlSeconds);
    if (!Number.isFinite(ttl) || ttl < 1) {
      this.warnOnce("cache_invalid_ttl");
      return false;
    }
    const result = await this.runWithCircuit("cache_set", async (client) =>
      client.set(this.key(key), value, { ex: ttl }));
    return result.available;
  }

  async del(...keys: string[]): Promise<boolean> {
    if (keys.length === 0) return false;
    const result = await this.runWithCircuit("cache_del", async (client) =>
      client.del(...keys.map((key) => this.key(key))));
    return result.available;
  }

  /** Cache-aside with per-process request coalescing; TTL is mandatory. */
  async cacheAside<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T> {
    const cached = await this.get<T>(key);
    if (cached !== null) return cached;

    const fullKey = this.key(key);
    const existing = this.inFlightLoads.get(fullKey) as Promise<T> | undefined;
    if (existing) return existing;

    const pending = (async () => {
      const value = await loader();
      // Avoid retrying a failed cache write during the same request. The source
      // data has already been loaded from MongoDB and remains authoritative.
      if (this.status === "connected") await this.set(key, value, ttlSeconds);
      return value;
    })();
    this.inFlightLoads.set(fullKey, pending);
    try {
      return await pending;
    } finally {
      if (this.inFlightLoads.get(fullKey) === pending) this.inFlightLoads.delete(fullKey);
    }
  }
}

export const redisService = new RedisService({
  enabled: env.upstashRedisEnabled,
  url: env.upstashRedisRestUrl,
  token: env.upstashRedisRestToken,
  keyPrefix: env.upstashRedisKeyPrefix,
  circuitBreakerCooldownMs: env.upstashRedisCircuitBreakerCooldownMs,
});
