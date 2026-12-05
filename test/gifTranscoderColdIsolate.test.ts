import { afterEach, expect, test, vi } from 'vitest';
import { ActivityStatus } from '../src/types/types';
import { app } from '../src/worker';
import harness from './helpers/harness';
import { botHeaders } from './helpers/data';

/* Kept alone in its own file: the race needs an isolate that has never probed the transcoder, and
   any earlier request in this module would leave an answer behind. */

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fetchGifActivity = async () => {
  // Snowcode for {"i":"991700"}, a post whose only media is a GIF
  const result = await app.request(
    new Request('https://fxtwitter.com/api/v1/statuses/660866676661615359525266', {
      headers: botHeaders
    }),
    undefined,
    harness
  );
  return (await result.json()) as ActivityStatus;
};

test('on a cold isolate, a newer probe seeing the transcoder down outranks an older healthy one', async () => {
  // Both probes start in the same millisecond, as concurrent requests in Workers often do
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
  const pending: ((response: Response) => void)[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname !== 'gif.fxtwitter.com') {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      return new Promise<Response>(resolve => pending.push(resolve));
    })
  );
  const errors = vi.spyOn(console, 'error');
  const logs = vi.spyOn(console, 'log');
  const mp4 = /HYxYHlnXsAA03qj\.mp4/;

  const older = fetchGifActivity();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  const newer = fetchGifActivity();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending[1](new Response(null, { status: 530 }));
  expect((await newer).media_attachments[0].url).toMatch(mp4);
  pending[0](new Response(null, { status: 404 }));
  expect((await older).media_attachments[0].url).toMatch(mp4);

  expect((await fetchGifActivity()).media_attachments[0].url).toMatch(mp4);
  expect(pending).toHaveLength(2);
  expect(
    errors.mock.calls.filter(([message]) => String(message).includes('GIF transcoder'))
  ).toHaveLength(1);
  expect(
    logs.mock.calls.filter(([message]) => String(message).includes('reachable again'))
  ).toEqual([]);
});
