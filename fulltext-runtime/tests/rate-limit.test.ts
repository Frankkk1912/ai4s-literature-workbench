import { describe, expect, it } from 'vitest';
import { FulltextError } from '../src/errors.js';
import { DEFAULT_RATE_LIMIT_POLICY, HostRateLimiter } from '../src/lib/rate-limit.js';

function clockFixture(start = 1_000_000) {
  let clock = start;
  const sleeps: number[] = [];
  return {
    now: () => clock,
    sleep: async (ms: number) => { sleeps.push(ms); clock += Math.max(0, ms); },
    advance: (ms: number) => { clock += ms; },
    sleeps,
  };
}

async function rejectRateLimited(): Promise<never> {
  throw new FulltextError('RATE_LIMITED', 'fixture');
}

describe('HostRateLimiter', () => {
  it('exposes the default policy values', () => {
    expect(DEFAULT_RATE_LIMIT_POLICY).toMatchObject({
      minIntervalMs: 1500, hourlyCapPerHost: 60, dailyCapPerHost: 300,
      hourlyCapTotal: 120, dailyCapTotal: 600, blockedHostCooldownMs: 15 * 60 * 1000,
    });
  });

  it('spaces requests to the same host but never delays a different host', async () => {
    const clock = clockFixture();
    const limiter = new HostRateLimiter({
      policy: { minIntervalMs: 1500, hourlyCapPerHost: 100, dailyCapPerHost: 100, hourlyCapTotal: 100, dailyCapTotal: 100 },
      now: clock.now, sleep: clock.sleep,
    });
    const seen: string[] = [];
    await limiter.run('a.example.org', async () => { seen.push('a1'); });
    await limiter.run('b.example.org', async () => { seen.push('b1'); });
    expect(clock.sleeps).toEqual([]);
    await limiter.run('a.example.org', async () => { seen.push('a2'); });
    expect(seen).toEqual(['a1', 'b1', 'a2']);
    expect(clock.sleeps).toEqual([1500]);
  });

  it('serializes tasks for one host and keeps the chain alive after a rejection', async () => {
    const clock = clockFixture();
    const limiter = new HostRateLimiter({
      policy: { minIntervalMs: 0, hourlyCapPerHost: 100, dailyCapPerHost: 100, hourlyCapTotal: 100, dailyCapTotal: 100 },
      now: clock.now, sleep: clock.sleep,
    });
    let active = 0;
    let overlapped = false;
    const task = async (fail: boolean) => {
      active += 1;
      if (active > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (fail) throw new Error('boom');
      return 'ok';
    };
    await expect(limiter.run('host', () => task(true))).rejects.toThrow('boom');
    await expect(limiter.run('host', () => task(false))).resolves.toBe('ok');
    await Promise.all([limiter.run('host', () => task(false)), limiter.run('host', () => task(false))]);
    expect(overlapped).toBe(false);
  });

  it('enforces the per-host hourly cap without touching other hosts', async () => {
    const clock = clockFixture();
    const limiter = new HostRateLimiter({
      policy: { minIntervalMs: 0, hourlyCapPerHost: 2, dailyCapPerHost: 10, hourlyCapTotal: 100, dailyCapTotal: 100 },
      now: clock.now, sleep: clock.sleep,
    });
    await limiter.run('capped.example.org', async () => 1);
    await limiter.run('capped.example.org', async () => 2);
    await expect(limiter.run('capped.example.org', async () => 3)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(limiter.drainWarnings()).toEqual([expect.stringContaining('capped.example.org reached its 2 requests/hour cap')]);
    // The capped host is isolated: another host still works.
    await expect(limiter.run('other.example.org', async () => 4)).resolves.toBe(4);
  });

  it('resets the per-host hourly window after an hour', async () => {
    const clock = clockFixture();
    const limiter = new HostRateLimiter({
      policy: { minIntervalMs: 0, hourlyCapPerHost: 1, dailyCapPerHost: 10, hourlyCapTotal: 100, dailyCapTotal: 100 },
      now: clock.now, sleep: clock.sleep,
    });
    await limiter.run('capped.example.org', async () => 1);
    await expect(limiter.run('capped.example.org', rejectRateLimited)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    clock.advance(60 * 60 * 1000 + 1);
    await expect(limiter.run('capped.example.org', async () => 2)).resolves.toBe(2);
  });

  it('enforces the total hourly and daily caps across all hosts', async () => {
    const clock = clockFixture();
    const limiter = new HostRateLimiter({
      policy: { minIntervalMs: 0, hourlyCapPerHost: 100, dailyCapPerHost: 100, hourlyCapTotal: 2, dailyCapTotal: 3 },
      now: clock.now, sleep: clock.sleep,
    });
    await limiter.run('one.example.org', async () => 1);
    await limiter.run('two.example.org', async () => 2);
    await expect(limiter.run('three.example.org', async () => 3)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(limiter.drainWarnings()[0]).toMatch(/workbench-wide 2 outbound requests\/hour cap/);
    clock.advance(60 * 60 * 1000 + 1);
    await limiter.run('three.example.org', async () => 3);
    await expect(limiter.run('four.example.org', async () => 4)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(limiter.drainWarnings().some((warning) => /workbench-wide 3 outbound requests\/day cap/.test(warning))).toBe(true);
  });

  it('pauses only the host that was reported blocked', async () => {
    const clock = clockFixture();
    const limiter = new HostRateLimiter({
      policy: { minIntervalMs: 0, hourlyCapPerHost: 100, dailyCapPerHost: 100, hourlyCapTotal: 100, dailyCapTotal: 100, blockedHostCooldownMs: 15 * 60 * 1000 },
      now: clock.now, sleep: clock.sleep,
    });
    limiter.reportBlocked('blocked.example.org');
    await expect(limiter.run('blocked.example.org', async () => 1)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(limiter.drainWarnings()).toEqual([expect.stringContaining('backing off from this host for 15 minutes')]);
    // The pause is host-scoped and expires with the cooldown.
    await expect(limiter.run('healthy.example.org', async () => 2)).resolves.toBe(2);
    clock.advance(15 * 60 * 1000 + 1);
    await expect(limiter.run('blocked.example.org', async () => 3)).resolves.toBe(3);
  });

  it('reports a custom block message once', () => {
    const limiter = new HostRateLimiter({ now: clockFixture().now, sleep: clockFixture().sleep });
    limiter.reportBlocked('x.example.org', 'custom message');
    limiter.reportBlocked('x.example.org', 'custom message');
    expect(limiter.drainWarnings()).toEqual(['custom message']);
    expect(limiter.drainWarnings()).toEqual([]);
  });
});
