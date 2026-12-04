import { z } from 'zod';
import { defaultDataDir, defaultExchangeRoot } from './lib/paths.js';
import { type RateLimitPolicy } from './lib/rate-limit.js';
import { parseHttpUrl } from './lib/safe-fetch.js';
import { InstitutionalOpenUrl } from './providers/institutional-openurl.js';

export interface FulltextConfig {
  dataDir: string;
  exchangeRoot: string;
  maxPdfBytes: number;
  httpTimeoutMs: number;
  unpaywallEmail?: string;
  institutionalResolver?: InstitutionalOpenUrl;
  institutionalLoginUrl?: string;
  rateLimit: Partial<RateLimitPolicy>;
}

function optionalSetting(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && !/^\$\{user_config\.[^}]+\}$/.test(trimmed) ? trimmed : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): FulltextConfig {
  const parsed = z.object({
    LITERATURE_FULLTEXT_DATA_DIR: z.string().min(1).optional(),
    LITERATURE_FULLTEXT_EXCHANGE_ROOT: z.string().min(1).optional(),
    LITERATURE_FULLTEXT_MAX_PDF_MB: z.coerce.number().int().min(1).max(100).default(50),
    LITERATURE_FULLTEXT_HTTP_TIMEOUT_SEC: z.coerce.number().int().min(5).max(120).default(30),
    // Unpaywall's documented public API requires a contact email; without one
    // the Unpaywall source is skipped and the other legal OA sources still run.
    LITERATURE_FULLTEXT_UNPAYWALL_EMAIL: z.string().trim().email().optional(),
    LITERATURE_FULLTEXT_HOST_MIN_INTERVAL_MS: z.coerce.number().int().min(0).max(60_000).optional(),
    LITERATURE_FULLTEXT_HOST_HOURLY_CAP: z.coerce.number().int().min(1).max(10_000).optional(),
    LITERATURE_FULLTEXT_HOST_DAILY_CAP: z.coerce.number().int().min(1).max(100_000).optional(),
    LITERATURE_FULLTEXT_TOTAL_HOURLY_CAP: z.coerce.number().int().min(1).max(10_000).optional(),
    LITERATURE_FULLTEXT_TOTAL_DAILY_CAP: z.coerce.number().int().min(1).max(100_000).optional(),
    LITERATURE_FULLTEXT_BLOCKED_HOST_COOLDOWN_SEC: z.coerce.number().int().min(1).max(86_400).optional(),
  }).parse(env);
  const rateLimit: Partial<RateLimitPolicy> = {};
  if (parsed.LITERATURE_FULLTEXT_HOST_MIN_INTERVAL_MS !== undefined) rateLimit.minIntervalMs = parsed.LITERATURE_FULLTEXT_HOST_MIN_INTERVAL_MS;
  if (parsed.LITERATURE_FULLTEXT_HOST_HOURLY_CAP !== undefined) rateLimit.hourlyCapPerHost = parsed.LITERATURE_FULLTEXT_HOST_HOURLY_CAP;
  if (parsed.LITERATURE_FULLTEXT_HOST_DAILY_CAP !== undefined) rateLimit.dailyCapPerHost = parsed.LITERATURE_FULLTEXT_HOST_DAILY_CAP;
  if (parsed.LITERATURE_FULLTEXT_TOTAL_HOURLY_CAP !== undefined) rateLimit.hourlyCapTotal = parsed.LITERATURE_FULLTEXT_TOTAL_HOURLY_CAP;
  if (parsed.LITERATURE_FULLTEXT_TOTAL_DAILY_CAP !== undefined) rateLimit.dailyCapTotal = parsed.LITERATURE_FULLTEXT_TOTAL_DAILY_CAP;
  if (parsed.LITERATURE_FULLTEXT_BLOCKED_HOST_COOLDOWN_SEC !== undefined) rateLimit.blockedHostCooldownMs = parsed.LITERATURE_FULLTEXT_BLOCKED_HOST_COOLDOWN_SEC * 1000;
  const template = optionalSetting(env.LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_URL_TEMPLATE);
  const name = optionalSetting(env.LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_NAME);
  const login = optionalSetting(env.LITERATURE_FULLTEXT_INSTITUTIONAL_LOGIN_URL);
  const institutionalResolver = template ? new InstitutionalOpenUrl(template, name) : undefined;
  return {
    dataDir: parsed.LITERATURE_FULLTEXT_DATA_DIR ?? defaultDataDir(env),
    exchangeRoot: parsed.LITERATURE_FULLTEXT_EXCHANGE_ROOT ?? defaultExchangeRoot(env),
    maxPdfBytes: parsed.LITERATURE_FULLTEXT_MAX_PDF_MB * 1024 * 1024,
    httpTimeoutMs: parsed.LITERATURE_FULLTEXT_HTTP_TIMEOUT_SEC * 1000,
    unpaywallEmail: parsed.LITERATURE_FULLTEXT_UNPAYWALL_EMAIL,
    institutionalResolver,
    institutionalLoginUrl: login ? parseHttpUrl(login).href : institutionalResolver?.origin,
    // Empty overrides mean the adapter's HostRateLimiter defaults apply.
    rateLimit,
  };
}
