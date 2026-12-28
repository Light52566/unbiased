// The daily active-install ping (#875): a reader whose feed reads are all CDN hits is still
// counted once a day, through an uncached POST /ping carrying the install id.
import { renderHook } from '@testing-library/react-native';
import { CLIENT_ID_HEADER } from '@unbiased/shared';
import { AppState, type AppStateStatus } from 'react-native';

import type * as ActivePing from '@/api/activePing';
import { pingActiveToday, resetActivePing } from '@/api/activePing';
import { resetClientId, setDeviceCounted } from '@/api/clientId';

// setup.ts stubs the hook for screen tests; this file tests the real one.
const { useActivePing } = jest.requireActual<typeof ActivePing>('@/api/activePing');

const ok = () => ({ ok: true, status: 204 }) as Response;

function fakeFetch(answer: () => Promise<Response> = async () => ok()) {
  return jest.fn(async (_url: string, _init?: RequestInit) => answer());
}

beforeEach(() => {
  resetActivePing();
  resetClientId();
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('pingActiveToday', () => {
  it('posts the install id to /ping once per UTC day', async () => {
    const fetchFn = fakeFetch();
    let now = new Date('2026-12-28T10:00:00Z');
    const ping = () => pingActiveToday('https://api.test', fetchFn as never, () => now);

    await ping();
    await ping();
    now = new Date('2026-12-28T23:59:00Z');
    await ping();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://api.test/ping');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get(CLIENT_ID_HEADER)).toMatch(/^[0-9a-f-]{36}$/);

    now = new Date('2026-12-29T00:01:00Z');
    await ping();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('tries again the same day after a failure', async () => {
    const fetchFn = jest
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
      .mockResolvedValue(ok());
    const ping = () => pingActiveToday('https://api.test', fetchFn as never);

    await expect(ping()).resolves.toBeUndefined();
    await ping();
    await ping();
    await ping();
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('sends nothing while counting is off', async () => {
    const fetchFn = fakeFetch();
    await setDeviceCounted(false);
    await pingActiveToday('https://api.test', fetchFn as never);
    expect(fetchFn).not.toHaveBeenCalled();

    await setDeviceCounted(true);
    await pingActiveToday('https://api.test', fetchFn as never);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('useActivePing', () => {
  it('pings on mount and again when the app returns to the foreground', async () => {
    const fetchFn = fakeFetch();
    globalThis.fetch = fetchFn as never;
    let onChange: ((status: AppStateStatus) => void) | undefined;
    const remove = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      onChange = listener as (status: AppStateStatus) => void;
      return { remove } as never;
    });

    const { unmount } = await renderHook(() => useActivePing());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]![0]).toMatch(/\/ping$/);

    // As if a new UTC day had begun while the app was in the background.
    resetActivePing();
    onChange?.('background');
    onChange?.('active');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchFn).toHaveBeenCalledTimes(2);

    await unmount();
    expect(remove).toHaveBeenCalled();
  });
});
