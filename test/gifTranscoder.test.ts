import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ActivityStatus } from '../src/types/types';
import { app } from '../src/worker';
import harness from './helpers/harness';
import { botHeaders } from './helpers/data';

let now = Date.UTC(2026, 0, 1);

beforeEach(() => {
  // Each test starts past the transcoder probe's cache window so it sees its own stub
  now += 10 * 60_000;
  vi.useFakeTimers({ toFake: ['Date'], now });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const advancePastProbeWindow = () => {
  now += 61_000;
  vi.setSystemTime(now);
};

type Probe = { url: string; method: string | undefined; redirect: string | undefined };

const stubTranscoder = (respond: (signal: AbortSignal) => Response | Promise<Response>) => {
  const probes: Probe[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname !== 'gif.fxtwitter.com') {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      probes.push({ url: url.toString(), method: init?.method, redirect: init?.redirect });
      return respond(init?.signal as AbortSignal);
    })
  );
  return probes;
};

const healthy = () => new Response(null, { status: 404 });
const originDown = () => new Response(null, { status: 530 });

// The GIF's own MP4, behind the redirect every other video goes through
const mp4Url = `https://api.fxtwitter.com/2/go?url=${encodeURIComponent(
  'https://video.twimg.com/tweet_video/HYxYHlnXsAA03qj.mp4'
)}`;
const transcodedUrl = /^https:\/\/gif\.fxtwitter\.com\/tweet_video\/HYxYHlnXsAA03qj\./;

const fetchGifActivity = async () => {
  // Snowcode for {"i":"991700"}, a post whose only media is a GIF
  const result = await app.request(
    new Request('https://fxtwitter.com/api/v1/statuses/660866676661615359525266', {
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  return (await result.json()) as ActivityStatus;
};

test('a GIF is sent through the transcoder while it is up', async () => {
  const probes = stubTranscoder(healthy);

  const response = await fetchGifActivity();

  expect(probes).toEqual([
    { url: 'https://gif.fxtwitter.com/', method: 'HEAD', redirect: 'manual' }
  ]);
  expect(response.media_attachments).toHaveLength(1);
  expect(response.media_attachments[0].type).toEqual('image');
  expect(response.media_attachments[0].url).toMatch(transcodedUrl);
});

test('a GIF falls back to its MP4 while the transcoder origin is down', async () => {
  stubTranscoder(originDown);

  const response = await fetchGifActivity();

  expect(response.media_attachments).toHaveLength(1);
  expect(response.media_attachments[0].type).toEqual('video');
  expect(response.media_attachments[0].url).toEqual(mp4Url);
});

test.each([
  ['a server error', 500],
  ['a redirect', 302]
])('a GIF falls back to its MP4 when the transcoder answers %s', async (_, status) => {
  stubTranscoder(
    () => new Response(null, { status, headers: { location: 'https://example.com/' } })
  );

  const response = await fetchGifActivity();

  expect(response.media_attachments[0].url).toEqual(mp4Url);
});

test('a GIF falls back to its MP4 when the transcoder cannot be reached', async () => {
  stubTranscoder(() => Promise.reject(new TypeError('Network connection lost')));

  const response = await fetchGifActivity();

  expect(response.media_attachments[0].url).toEqual(mp4Url);
});

test('a GIF falls back to its MP4 when the transcoder does not answer in time', async () => {
  stubTranscoder(
    signal =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  );

  const response = await fetchGifActivity();

  expect(response.media_attachments[0].url).toEqual(mp4Url);
});

test('the transcoder is probed once per cache window, not once per request', async () => {
  const probes = stubTranscoder(originDown);

  await fetchGifActivity();
  await fetchGifActivity();

  expect(probes).toHaveLength(1);
});

test('GIFs are transcoded again once the transcoder recovers', async () => {
  let respond = originDown;
  const probes = stubTranscoder(() => respond());

  expect((await fetchGifActivity()).media_attachments[0].url).toEqual(mp4Url);
  respond = healthy;
  advancePastProbeWindow();

  expect((await fetchGifActivity()).media_attachments[0].url).toMatch(transcodedUrl);
  expect(probes).toHaveLength(2);
});

test('other requests keep the last answer while one probes the transcoder again', async () => {
  let answerProbe: (response: Response) => void = () => {
    throw new Error('No probe is waiting');
  };
  let respond: () => Response | Promise<Response> = healthy;
  const probes = stubTranscoder(() => respond());
  await fetchGifActivity();
  advancePastProbeWindow();
  respond = () => new Promise<Response>(resolve => (answerProbe = resolve));

  const probing = fetchGifActivity();
  await vi.waitFor(() => expect(probes).toHaveLength(2));
  const meanwhile = await fetchGifActivity();
  answerProbe(originDown());

  expect(meanwhile.media_attachments[0].url).toMatch(transcodedUrl);
  expect((await probing).media_attachments[0].url).toEqual(mp4Url);
  expect(probes).toHaveLength(2);
});

test('the HTML embed plays the GIF as its MP4 while the transcoder is down', async () => {
  stubTranscoder(originDown);

  const result = await app.request(
    new Request('https://fxtwitter.com/jack/status/991700', {
      headers: { 'User-Agent': 'Twitterbot/1.0' }
    }),
    undefined,
    harness
  );
  const html = await result.text();

  expect(html).toContain('og:video');
  expect(html).not.toContain('gif.fxtwitter.com');
  expect(html).toContain('HYxYHlnXsAA03qj.mp4');
});
