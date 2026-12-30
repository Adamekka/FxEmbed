import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { app } from '../src/worker';
import { botHeaders, humanHeaders } from './helpers/data';
import harness from './helpers/harness';
import tweetMock from './mocks/TweetResultByRestId/991610.json';

const signalHeaders = { 'User-Agent': 'WhatsApp/2' };
const whatsAppHeaders = { 'User-Agent': 'WhatsApp/2.23.20.0' };

const fetchLink = (url: string, headers: Record<string, string>, env: unknown = harness) =>
  app.request(new Request(url, { headers }), undefined, env as typeof harness);

const metaContent = (html: string, property: string) =>
  html.match(new RegExp(`<meta property="${property}" content="([^"]*)"`))?.[1];

type Tweet = typeof tweetMock.data.tweetResult.result;

const tweetWithTwoVideos = (): Tweet => {
  const tweet = structuredClone(tweetMock.data.tweetResult.result);
  // An ID that no other mock answers for
  tweet.rest_id = '991611';
  tweet.legacy.id_str = '991611';
  tweet.legacy.conversation_id_str = '991611';
  // Both videos in the mock share their URLs, which would hide a card of the wrong one
  const [first, second] = tweet.legacy.extended_entities.media;
  tweet.legacy.extended_entities.media = [
    first,
    JSON.parse(JSON.stringify(second).replaceAll('1841204388993646595', '1841204388993646596'))
  ];
  return tweet;
};

const serve = (tweet: Tweet) => ({
  TwitterProxy: {
    fetch: async (request: string) =>
      new URL(request).pathname.endsWith('/TweetResultByRestId')
        ? Response.json({ data: { tweetResult: { result: tweet } } })
        : harness.TwitterProxy.fetch(request)
  }
});

let now = Date.UTC(2026, 0, 1);

beforeEach(() => {
  // Each test starts past the GIF transcoder probe's cache window so it sees its own stub
  now += 10 * 60_000;
  vi.useFakeTimers({ toFake: ['Date'], now });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.each([
  ['https://d.fxtwitter.com/x/status/991611', 0],
  ['https://d.fxtwitter.com/x/status/991611/video/2', 1],
  ['https://d.fxtwitter.com/x/status/991611/video/9', 0],
  ['https://fxtwitter.com/x/status/991611.mp4', 0]
])('Signal gets a card of the video that %s opens', async (url, index) => {
  const tweet = tweetWithTwoVideos();
  const card = await fetchLink(url, signalHeaders, serve(tweet));
  const html = await card.text();

  expect(card.status).toBe(200);
  expect(card.headers.get('location')).toBeNull();
  expect(metaContent(html, 'og:title')).toContain('(@');
  expect(metaContent(html, 'og:description')).toContain('Sulphur-crested Cockatoo');
  expect(metaContent(html, 'og:image')).toBe(
    tweet.legacy.extended_entities.media[index].media_url_https
  );

  const tapped = await fetchLink(url, humanHeaders, serve(tweet));
  expect(tapped.status).toBe(302);
  expect(decodeURIComponent(tapped.headers.get('location') ?? '')).toContain(
    metaContent(html, 'og:video')
  );
});

test.each([
  ['a browser', humanHeaders],
  ['Discord', botHeaders],
  ['WhatsApp', whatsAppHeaders]
])('%s still gets the video file from a direct link', async (_name, headers) => {
  const response = await fetchLink('https://d.fxtwitter.com/x/status/991610', headers);

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toContain('.mp4');
});

test('Signal still gets the image from a direct link to a photo', async () => {
  const response = await fetchLink(
    'https://d.fxtwitter.com/x/status/1848831595014459513',
    signalHeaders
  );

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toContain('https://pbs.twimg.com/media/');
});

test.each(['', '/photo/1'])(
  'Signal gets a card of a GIF that opens as an MP4 (%s)',
  async suffix => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 530 }));
    const response = await fetchLink(
      `https://d.fxtwitter.com/x/status/991700${suffix}`,
      signalHeaders
    );
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(metaContent(html, 'og:video')).toContain('HYxYHlnXsAA03qj.mp4');
    expect(metaContent(html, 'og:image')).toContain('https://pbs.twimg.com/tweet_video_thumb/');
  }
);

test('Signal still gets the image from a direct link to a transcoded GIF', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  const response = await fetchLink('https://d.fxtwitter.com/x/status/991700', signalHeaders);

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toMatch(/^https:\/\/gif\.fxtwitter\.com\/.*\.gif/);
});

test("Signal's card for a direct video link is translated like any other card", async () => {
  const tweet = tweetWithTwoVideos();
  tweet.legacy.lang = 'ja';
  tweet.legacy.full_text = 'ツイッターを始めました';
  tweet.legacy.display_text_range = [0, tweet.legacy.full_text.length];
  const description = async (url: string) =>
    metaContent(await (await fetchLink(url, signalHeaders, serve(tweet))).text(), 'og:description');

  const direct = await description('https://d.fxtwitter.com/x/status/991611');
  expect(direct).toContain('Just started using Twitter');
  expect(direct).toBe(await description('https://fxtwitter.com/x/status/991611'));
  expect(await description('https://d.fxtwitter.com/x/status/991611/original')).not.toContain(
    'Just started using Twitter'
  );
});

test("Signal's responses are cached apart from other bots' and people's", async () => {
  const keys: string[] = [];
  vi.stubGlobal('caches', {
    default: {
      match: async (key: Request) => {
        keys.push(key.url);
        return new Response('cached');
      }
    }
  });
  for (const headers of [signalHeaders, whatsAppHeaders, humanHeaders]) {
    await fetchLink('https://d.fxtwitter.com/x/status/991610', headers);
  }

  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(3);
});
