import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  morningWatchDate,
  notifyMorningWatch,
  postMorningWatchWebhook,
  runMorningWatch,
} from '../scripts/lib/morning-watch-webhook';

const now = new Date('2026-07-06T07:30:00Z');
const date = '2026-07-06';
const retryIntervalMs = 45 * 60_000;
const endpoint = 'https://webhook.example.invalid/morning-watch';
const key = 'fixture-bearer-key';

describe('notifyMorningWatch', () => {
  let root: string;
  let stateDir: string;
  let deliveredDir: string;
  let statePath: string;
  const post = vi.fn<(date: string) => Promise<void>>(async () => {});

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'morning-watch-test-'));
    stateDir = join(root, 'state');
    deliveredDir = join(root, 'delivered');
    statePath = join(stateDir, `${date}.json`);
    post.mockReset();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function notify(instant = now, complete = true) {
    return notifyMorningWatch(instant, complete, { stateDir, deliveredDir, post });
  }

  function writeAttempt(count: number, ageMs: number) {
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(statePath, JSON.stringify({ count, lastAt: now.getTime() - ageMs }), { mode: 0o600 });
  }

  function readAttempt() {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  }

  it('skips an incomplete snapshot', async () => {
    await expect(notify(now, false)).resolves.toBe('skipped');
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ['Saturday', '2026-07-03T23:30:00Z', '2026-07-04'],
    ['Sunday', '2026-07-05T07:30:00Z', '2026-07-05'],
  ])('skips %s in London', async (_day, instant, londonDate) => {
    const weekend = new Date(instant);
    expect(morningWatchDate(weekend)).toBe(londonDate);
    await expect(notify(weekend)).resolves.toBe('skipped');
    expect(post).not.toHaveBeenCalled();
  });

  it('skips when the delivery marker exists', async () => {
    mkdirSync(deliveredDir);
    writeFileSync(join(deliveredDir, `${date}.delivered`), '');
    await expect(notify()).resolves.toBe('skipped');
    expect(post).not.toHaveBeenCalled();
  });

  it('persists the first attempt with private permissions before posting', async () => {
    post.mockImplementationOnce(async () => {
      expect(readAttempt()).toEqual({ count: 1, lastAt: now.getTime() });
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(readdirSync(stateDir)).toEqual([`${date}.json`]);
    });
    await expect(notify()).resolves.toBe('accepted');
    expect(post).toHaveBeenCalledExactlyOnceWith(date);
  });

  it('waits for delivery within 45 minutes of the last attempt', async () => {
    writeAttempt(1, retryIntervalMs - 1);
    await expect(notify()).resolves.toBe('awaiting-delivery');
    expect(post).not.toHaveBeenCalled();
  });

  it('records and posts a second attempt once 45 minutes have elapsed', async () => {
    writeAttempt(1, retryIntervalMs);
    await expect(notify()).resolves.toBe('accepted');
    expect(readAttempt()).toEqual({ count: 2, lastAt: now.getTime() });
    expect(post).toHaveBeenCalledExactlyOnceWith(date);
  });

  it('stops after three attempts even when the retry interval has elapsed', async () => {
    writeAttempt(3, retryIntervalMs + 1);
    await expect(notify()).resolves.toBe('attempt-limit');
    expect(post).not.toHaveBeenCalled();
  });

  it('leaves the recorded attempt in place and propagates a post failure', async () => {
    const error = new Error('post failed');
    post.mockRejectedValueOnce(error);
    await expect(notify()).rejects.toBe(error);
    expect(readAttempt()).toEqual({ count: 1, lastAt: now.getTime() });
  });
});

describe('postMorningWatchWebhook', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('GROK_MORNING_WATCH_WEBHOOK_URL', endpoint);
    vi.stubEnv('GROK_MORNING_WATCH_WEBHOOK_KEY', key);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ['missing key', endpoint, undefined],
    ['HTTP URL', 'http://webhook.example.invalid/morning-watch', key],
    ['embedded credentials', 'https://user:password@webhook.example.invalid/morning-watch', key],
  ])('rejects %s with a configuration error and sends nothing', async (_reason, url, configuredKey) => {
    vi.stubEnv('GROK_MORNING_WATCH_WEBHOOK_URL', url);
    vi.stubEnv('GROK_MORNING_WATCH_WEBHOOK_KEY', configuredKey);
    await expect(postMorningWatchWebhook(date)).rejects.toThrow(
      /^Configure the Grok morning watch HTTPS webhook URL and bearer key on the Home Hub$/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the event with Bearer auth and rejects redirects', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(postMorningWatchWebhook(date)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(new URL(endpoint), {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'trade_journal.portfolio_ready', date }),
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
  });

  it('reports the HTTP status without response details', async () => {
    fetchMock.mockResolvedValueOnce(new Response(`${endpoint} ${key}`, { status: 503 }));
    await expect(postMorningWatchWebhook(date)).rejects.toThrow(
      /^Grok morning watch webhook returned HTTP 503$/,
    );
  });

  it('omits transport error details', async () => {
    fetchMock.mockRejectedValueOnce(new Error(`${endpoint} ${key}`));
    await expect(postMorningWatchWebhook(date)).rejects.toThrow(
      /^Could not reach the Grok morning watch webhook$/,
    );
  });
});

describe('runMorningWatch', () => {
  afterEach(() => vi.restoreAllMocks());

  it('honors the opt-out without calling notify', async () => {
    const notify = vi.fn<typeof notifyMorningWatch>();
    await expect(runMorningWatch(true, { TJ_MORNING_WATCH_NOTIFY: '0' }, notify))
      .resolves.toEqual({ status: 'disabled' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('passes snapshot completeness to notify and reports the status', async () => {
    const notify = vi.fn<typeof notifyMorningWatch>().mockResolvedValue('skipped');
    await expect(runMorningWatch(false, {}, notify)).resolves.toEqual({ status: 'skipped' });
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(Date), false);
  });

  it.each([
    ['an Error', new Error('post failed'), 'post failed'],
    ['a non-Error', 'untrusted details', 'Morning watch notification failed'],
    ['an Error containing the URL', new Error(endpoint), 'Morning watch notification failed'],
    ['an Error containing the key', new Error(key), 'Morning watch notification failed'],
  ])('warns and returns an error status for %s', async (_reason, error, message) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const notify = vi.fn<typeof notifyMorningWatch>().mockRejectedValue(error);
    const env = {
      GROK_MORNING_WATCH_WEBHOOK_URL: endpoint,
      GROK_MORNING_WATCH_WEBHOOK_KEY: key,
    };
    await expect(runMorningWatch(true, env, notify)).resolves.toEqual({ status: 'error', error: message });
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[MorningWatch] ${message}`);
  });
});
