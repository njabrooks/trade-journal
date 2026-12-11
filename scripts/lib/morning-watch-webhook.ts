import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zonedIsoDate } from '../../src/lib/ingestion/flex/statementDate.js';

const event = 'trade_journal.portfolio_ready';
const retryIntervalMs = 45 * 60_000;
const maxAttempts = 3;
const deliveryDirectory = '/Users/home-hub/Documents/chad-snapshots';
const stateDirectory = fileURLToPath(new URL('../../logs/morning-watch-webhook/', import.meta.url));

export function morningWatchDate(now: Date): string {
  return zonedIsoDate(now, 'Europe/London');
}

export async function postMorningWatchWebhook(date: string, test = false): Promise<void> {
  const key = process.env.GROK_MORNING_WATCH_WEBHOOK_KEY?.trim();
  const endpoint = process.env.GROK_MORNING_WATCH_WEBHOOK_URL?.trim() ?? '';
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (!key || !url || url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Configure the Grok morning watch HTTPS webhook URL and bearer key on the Home Hub');
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, date, ...(test ? { mode: 'test' } : {}) }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error('Could not reach the Grok morning watch webhook');
  }
  void response.body?.cancel().catch(() => {});
  if (response.status !== 200) throw new Error(`Grok morning watch webhook returned HTTP ${response.status}`);
}

/** Run under the portfolio snapshot wrapper's lock. Grok owns the shared delivery marker. */
export async function notifyMorningWatch(
  now: Date,
  complete: boolean,
  { deliveredDir = deliveryDirectory, stateDir = stateDirectory, post = postMorningWatchWebhook } = {},
): Promise<'skipped' | 'accepted' | 'awaiting-delivery' | 'attempt-limit'> {
  const date = morningWatchDate(now);
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (!complete || day === 0 || day === 6 || existsSync(join(deliveredDir, `${date}.delivered`))) return 'skipped';

  const statePath = join(stateDir, `${date}.json`);
  const attempt = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf-8')) as { count: number; lastAt: number } : null;
  if (attempt && now.getTime() - attempt.lastAt < retryIntervalMs) return 'awaiting-delivery';
  if (attempt && attempt.count >= maxAttempts) return 'attempt-limit';

  // Persist before posting so an ambiguous timeout or restart cannot immediately wake Grok twice.
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const temp = `${statePath}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ count: 1 + (attempt?.count ?? 0), lastAt: now.getTime() }), { mode: 0o600, flag: 'wx' });
  renameSync(temp, statePath);
  await post(date);
  return 'accepted';
}

export async function runMorningWatch(
  complete: boolean,
  env: Record<string, string | undefined> = process.env,
  notify = notifyMorningWatch,
) {
  if (env.TJ_MORNING_WATCH_NOTIFY === '0') return { status: 'disabled' };
  try {
    const status = await notify(new Date(), complete);
    return { status };
  } catch (error) {
    const genericMessage = 'Morning watch notification failed';
    const details = error instanceof Error ? error.message : genericMessage;
    const containsWebhookConfig = [
      env.GROK_MORNING_WATCH_WEBHOOK_URL?.trim(),
      env.GROK_MORNING_WATCH_WEBHOOK_KEY?.trim(),
    ].some(value => value && details.includes(value));
    const message = containsWebhookConfig ? genericMessage : details;
    console.warn(`[MorningWatch] ${message}`);
    return { status: 'error', error: message };
  }
}
