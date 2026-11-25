import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from './run.js';

const WEBHOOK = 'https://chat.googleapis.com/v1/spaces/X/messages?key=SECRET&token=SECRET';
const HOUR = 60 * 60_000;

const sys = vi.hoisted(() => ({ freeMem: 4 * 1024 ** 3 }));
vi.mock('node:os', () => ({ freemem: () => sys.freeMem }));
vi.mock('node:fs/promises', () => ({ statfs: async () => ({ bavail: 50, blocks: 100 }) }));
vi.mock('../env.js', () => ({
  env: { PREVIEWS_DIR: '/previews', GOOGLE_CHAT_WEBHOOK_URL: WEBHOOK },
}));

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
  async () => new Response('{}', { status: 200 }),
);
let spendUsd = 0;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const ctx = {
  db: { select: () => ({ from: () => ({ where: async () => [{ usd: String(spendUsd) }] }) }) },
  boss: { getQueues: async () => [] },
  log,
} as unknown as Ctx;

let handleAlerts: (ctx: Ctx) => Promise<void>;
const sentTexts = () =>
  fetchMock.mock.calls.map(
    ([, init]) => (JSON.parse(init.body as string) as { text: string }).text,
  );

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  log.info.mockClear();
  spendUsd = 0;
  sys.freeMem = 4 * 1024 ** 3;
  vi.resetModules(); // fresh de-duplication state per test
  ({ handleAlerts } = await import('./alerts.js'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('alerts de-duplication', () => {
  it('sends nothing while every check is under its threshold', async () => {
    spendUsd = 25; // the alert fires only above $25
    await handleAlerts(ctx);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fires once, is not re-sent within the re-notify interval, and is re-sent after it', async () => {
    spendUsd = 26;
    await handleAlerts(ctx);
    expect(sentTexts()).toEqual(['page-flow alert\n• AI spend today: $26.00']);

    vi.setSystemTime(Date.now() + HOUR); // exactly one interval: still suppressed
    await handleAlerts(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1);
    await handleAlerts(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not reset the interval when a condition recovers and trips again', async () => {
    spendUsd = 30;
    await handleAlerts(ctx);
    spendUsd = 0;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await handleAlerts(ctx);
    spendUsd = 30;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await handleAlerts(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + HOUR);
    await handleAlerts(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('de-duplicates per kind: a new kind is sent alone while another is suppressed', async () => {
    spendUsd = 30;
    await handleAlerts(ctx);
    sys.freeMem = 100 * 1024 ** 2;
    vi.setSystemTime(Date.now() + 60_000);
    await handleAlerts(ctx);
    expect(sentTexts()[1]).toBe('page-flow alert\n• Low memory: 100 MB free');
  });

  it('keeps the state unsent when the webhook fails, and never logs the webhook URL', async () => {
    spendUsd = 30;
    fetchMock.mockResolvedValueOnce(new Response('no', { status: 500 }));
    const err = await handleAlerts(ctx).catch((e: Error) => e);
    expect((err as Error).message).toBe('Google Chat webhook returned 500');
    await handleAlerts(ctx); // retried on the next check, not suppressed
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => url === WEBHOOK)).toBe(true);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('SECRET');
  });
});
