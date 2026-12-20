import { afterEach, expect, test, vi } from 'vitest';
import { fetchByRestId } from '@fxembed/atmosphere/providers/twitter/conversation';
import { processMedia } from '@fxembed/atmosphere/helpers/media';
import type { TwitterBuildHost } from '@fxembed/atmosphere/providers/twitter/build-host';
import { app } from '../src/worker';
import { initCredentials } from '../src/providers/twitter/proxy/credentials';
import { Strings } from '../src/strings';
import { encodeSnowcode } from '../src/helpers/snowcode';
import { botHeaders } from './helpers/data';
import {
  getTwitterProviderEnv,
  getTwitterProxyRuntime,
  setTwitterProviderEnv,
  setTwitterProxyRuntime
} from '@fxembed/atmosphere/providers/twitter-runtime';
import {
  TWITTER_RELAY_HEADER,
  localizeRelayedMedia
} from '@fxembed/atmosphere/providers/twitter/relay';
import type { APITwitterStatus } from '@fxembed/atmosphere/types/api-schemas';
import type { SocialThread } from '@fxembed/atmosphere/types/api-status';
import fixture from './mocks/TweetResultByRestId/20.json';
import japaneseParent from './mocks/TweetResultByRestId/21.json';
import replyFixture from './mocks/TweetResultByRestId/991804.json';
import youtubeFixture from './mocks/TweetResultByRestId/22.json';
import relayedStatusFixture from './mocks/relay/status-20.json';
import relayedThreadFixture from './mocks/relay/thread-20.json';

const workerProxyRuntime = getTwitterProxyRuntime();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setTwitterProviderEnv({ relayApiRoot: null });
  setTwitterProxyRuntime(workerProxyRuntime);
});

// No account proxy or credential key, so requests take the guest API path.
const guestHost: TwitterBuildHost = {
  t: key => key,
  automaticTranslation: false,
  hedgeStatusRelay: false
};

const stubGuestApi = (respond: (url: URL, init: RequestInit | undefined) => unknown) => {
  const graphqlUrls: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith('/guest/activate.json')) {
        return new Response(JSON.stringify({ guest_token: '1' }));
      }
      graphqlUrls.push(url);
      const answer = await respond(url, init);
      return answer instanceof Response ? answer : new Response(JSON.stringify(answer));
    })
  );
  return graphqlUrls;
};

test('a cached guest miss is confirmed past the edge cache', async () => {
  const graphqlUrls = stubGuestApi(url =>
    url.searchParams.has('_') ? fixture : { data: { tweetResult: {} } }
  );

  const response = await fetchByRestId('20', guestHost, false, undefined);

  expect(response.data?.tweetResult?.result).toEqual(fixture.data.tweetResult.result);
  expect(graphqlUrls.map(url => url.searchParams.has('_'))).toEqual([false, true]);
});

test('a guest response that stalls mid-body is retried', async () => {
  vi.useFakeTimers();
  let attempts = 0;
  stubGuestApi((_url, init) => {
    attempts++;
    if (attempts > 1) return fixture;
    // Headers arrive, then the body never finishes; like fetch, the stream fails on abort.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":'));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
      }
    });
    return new Response(body, { status: 200 });
  });

  const response = fetchByRestId('20', guestHost, false, undefined);
  await vi.advanceTimersByTimeAsync(3500);

  expect((await response).data?.tweetResult?.result).toEqual(fixture.data.tweetResult.result);
  expect(attempts).toBe(2);
});

test('a found guest post is served from the edge cache', async () => {
  const graphqlUrls = stubGuestApi(() => fixture);

  await fetchByRestId('20', guestHost, false, undefined);

  expect(graphqlUrls.map(url => url.searchParams.has('_'))).toEqual([false]);
});

test('a missing guest post stays missing after one confirmation', async () => {
  const graphqlUrls = stubGuestApi(() => ({ data: { tweetResult: {} } }));

  const response = await fetchByRestId('20', guestHost, false, undefined);

  expect(response.data?.tweetResult).toEqual({});
  expect(graphqlUrls).toHaveLength(2);
});

test('a rejected guest token is replaced and the request retried', async () => {
  const rejections = [
    new Response(JSON.stringify({ errors: [{ code: 239, message: 'Bad guest token' }] }), {
      status: 403
    }),
    new Response(JSON.stringify({ errors: [{ code: 88, message: 'Rate limit exceeded' }] }), {
      status: 429
    })
  ];
  const graphqlUrls = stubGuestApi(() => rejections.shift() ?? fixture);

  const response = await fetchByRestId('20', guestHost, false, undefined);

  expect(response.data?.tweetResult?.result).toEqual(fixture.data.tweetResult.result);
  expect(graphqlUrls).toHaveLength(3);
});

test('a guest token is cached, reused, and evicted once rejected', async () => {
  await caches.default.delete('https://api.x.com/1.1/guest/activate.json');
  const pending: Promise<unknown>[] = [];
  const cachingHost: TwitterBuildHost = {
    ...guestHost,
    waitUntil: p => pending.push(Promise.resolve(p))
  };
  const lookup = async () => {
    await fetchByRestId('20', cachingHost, false, undefined);
    await Promise.all(pending.splice(0));
  };
  let activations = 0;
  let rejectNext = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith('/guest/activate.json')) {
        activations++;
        return new Response(JSON.stringify({ guest_token: String(activations) }));
      }
      if (rejectNext) {
        rejectNext = false;
        return new Response(JSON.stringify({ errors: [{ code: 239 }] }), { status: 403 });
      }
      // A low remaining rate limit also evicts the token, so report plenty left.
      return new Response(JSON.stringify(fixture), {
        headers: { 'x-rate-limit-remaining': '100' }
      });
    })
  );

  await lookup();
  await lookup();
  expect(activations).toBe(1);

  rejectNext = true;
  await lookup();
  expect(activations).toBe(2);
});

// Without the test harness's account proxy, the worker takes the guest API path.
const requestWithoutAccountProxy = (url: string, env: object = {}) =>
  app.request(new Request(url, { method: 'GET', headers: botHeaders }), undefined, env);

/* X gives guests no translations, so a guest instance translates with Workers AI */
const workersAI = {
  AI: {
    run: async () => ({
      // Workers AI answers Gemma requests with an OpenAI-style chat completion
      choices: [{ message: { role: 'assistant', content: 'Just started using Twitter' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  }
};

test('a guest API failure embeds as an API error', async () => {
  stubGuestApi(() => ({ errors: [{ code: 88, message: 'Rate limit exceeded' }] }));

  const response = await requestWithoutAccountProxy('https://fxtwitter.com/jack/status/20');

  expect(await response.text()).toContain(Strings.ERROR_API_FAIL);
});

test('a missing guest post embeds as nonexistent', async () => {
  stubGuestApi(() => ({ data: { tweetResult: {} } }));

  const response = await requestWithoutAccountProxy('https://fxtwitter.com/jack/status/20');

  expect(await response.text()).toContain(Strings.ERROR_TWEET_NOT_FOUND);
});

test('a guest API failure answers the status API with 500', async () => {
  stubGuestApi(() => ({ errors: [{ code: 88, message: 'Rate limit exceeded' }] }));

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(500);
});

// X's answer to logged-out users for a post marked sensitive.
const guestTombstone = { data: { tweetResult: { result: { __typename: 'TweetTombstone' } } } };

test('a guest tombstone is a final answer', async () => {
  const graphqlUrls = stubGuestApi(() => guestTombstone);

  const response = await fetchByRestId('20', guestHost, false, undefined);

  expect(response.data?.tweetResult?.result?.__typename).toBe('TweetTombstone');
  expect(graphqlUrls).toHaveLength(1);
});

// Real /2 answers from api.fxtwitter.com, so the relay is checked against what FxTwitter sends.
const relayedThread = relayedStatusFixture;

test('a guest tombstone is fetched from the relay', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedThread : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ...relayedThread,
    status: { ...relayedThread.status, possibly_sensitive: false, source: null }
  });
  expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual([
    '/2/status/20'
  ]);
});

const unavailablePost = {
  type: 'tombstone',
  provider: 'twitter',
  reason: 'unavailable',
  message: 'This post is unavailable',
  id: '20'
};

const relayMiss = (status: typeof unavailablePost | null) =>
  Response.json({ code: 404, status, thread: null, author: null }, { status: 404 });

test.each([
  ['missing', null],
  ['deleted', { ...unavailablePost, reason: 'deleted' }],
  ['private', { ...unavailablePost, reason: 'private' }],
  ['a different post', { ...unavailablePost, id: '21' }]
] as const)('a relay miss for %s does not trigger a thread lookup', async (_, status) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayMiss(status) : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
  expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual([
    '/2/status/20'
  ]);
});

test('a generic relay miss recovers only the requested post in the same language', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const requests: string[] = [];
  stubGuestApi((url, init) => {
    if (url.hostname !== 'relay.test') return guestTombstone;
    requests.push(`${url.pathname}${url.search}`);
    expect(new Headers(init?.headers).get(TWITTER_RELAY_HEADER)).toBe('1');
    if (url.pathname === '/2/status/20') return relayMiss(unavailablePost);
    // An unreadable date on a different post must not hide the requested post.
    const neighbor = { ...relayedThreadFixture.status, id: '21', created_at: 'unknown' };
    return { ...relayedThreadFixture, thread: [...relayedThreadFixture.thread, neighbor] };
  });

  const response = await requestWithoutAccountProxy(
    'https://api.fxtwitter.com/2/status/20?lang=de'
  );

  expect(requests).toEqual(['/2/status/20?lang=de', '/2/thread/20?lang=de']);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: { id: '20' }, thread: null });
});

test.each(['another post', 'another miss'])('thread recovery stops after %s', async result => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url => {
    if (url.hostname !== 'relay.test') return guestTombstone;
    if (url.pathname === '/2/status/20' || result === 'another miss') {
      return relayMiss(unavailablePost);
    }
    return { ...relayedThreadFixture, status: { ...relayedThreadFixture.status, id: '21' } };
  });

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
  expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual([
    '/2/status/20',
    '/2/thread/20'
  ]);
});

test('a relayed post with another id is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, id: '21' } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a relayed post missing fields the renderers read is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const { text: _text, ...statusWithoutText } = relayedThread.status;
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? { ...relayedThread, status: statusWithoutText } : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a failing relay falls back to the tombstone', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url => {
    if (url.hostname === 'relay.test') throw new TypeError('Network connection lost');
    return guestTombstone;
  });

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a thread lookup asks the relay for the thread in the same language', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const relayRequests: { url: URL; marked: boolean }[] = [];
  stubGuestApi((url, init) => {
    if (url.hostname !== 'relay.test') return guestTombstone;
    relayRequests.push({ url, marked: new Headers(init?.headers).has(TWITTER_RELAY_HEADER) });
    return relayedThreadFixture;
  });

  const response = await requestWithoutAccountProxy(
    'https://api.fxtwitter.com/2/thread/20?lang=de'
  );

  expect(response.status).toBe(200);
  expect(
    relayRequests.map(({ url, marked }) => ({ path: url.pathname, query: url.search, marked }))
  ).toEqual([{ path: '/2/thread/20', query: '?lang=de', marked: true }]);
});

test('a request from another relay is not relayed again', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedThread : guestTombstone
  );

  const response = await app.request(
    new Request('https://api.fxtwitter.com/2/status/20', {
      headers: { ...botHeaders, [TWITTER_RELAY_HEADER]: '1' }
    }),
    undefined,
    {}
  );

  expect(response.status).toBe(404);
  expect(urls.filter(url => url.hostname === 'relay.test')).toEqual([]);
});

test('the legacy API keeps the tombstone instead of a v2 relayed post', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedThread : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/status/20');

  expect(response.status).toBe(404);
  expect(urls.filter(url => url.hostname === 'relay.test')).toEqual([]);
});

test('a relayed post with an unreadable date is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, created_at: 'unknown' } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a tombstone that explains itself is not relayed', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const suspended = {
    data: {
      tweetResult: {
        result: {
          __typename: 'TweetTombstone',
          tombstone: { text: { text: 'This Post is from a suspended account.', entities: [] } }
        }
      }
    }
  };
  const urls = stubGuestApi(url => (url.hostname === 'relay.test' ? relayedThread : suspended));

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
  expect(urls.filter(url => url.hostname === 'relay.test')).toEqual([]);
});

test.each([
  ['status', 0, [3500]],
  ['thread recovery', 2680, [3500, 2320]],
  ['thread recovery', 3499.5, [3500, 1500]],
  ['thread recovery', 5000, [3500]]
] as const)('relay %s respects the deadline after %d ms', async (step, elapsed, limits) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(10));
  stubGuestApi((url, init) => {
    if (url.hostname !== 'relay.test') return guestTombstone;
    if (step === 'thread recovery' && url.pathname === '/2/status/20') {
      now += elapsed;
      return relayMiss(unavailablePost);
    }
    // Headers arrive, then the body never finishes; like fetch, the stream fails on abort.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"code":200,'));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
      }
    });
    return new Response(body, { status: 200 });
  });

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
  expect(timeouts.mock.calls.map(([ms]) => ms)).toEqual(limits);
});

test('a marked embed request is not relayed again', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedThread : guestTombstone
  );

  await app.request(
    new Request('https://fxtwitter.com/jack/status/20', {
      headers: { ...botHeaders, [TWITTER_RELAY_HEADER]: '1' }
    }),
    undefined,
    {}
  );

  expect(urls.filter(url => url.hostname === 'relay.test')).toEqual([]);
});

test('a relayed thread that does not match the API schema is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? { ...relayedThread, thread: {} } : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a relayed author with an unreadable join date is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const status = relayedThread.status;
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...status, author: { ...status.author, joined: 'unknown' } } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('an explicit logged-out NSFW answer is fetched from the relay', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? relayedThread
      : {
          data: {
            tweetResult: { result: { __typename: 'TweetUnavailable', reason: 'NsfwLoggedOut' } }
          }
        }
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(200);
});

test('an instance with an X account proxy does not relay', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedThread : guestTombstone
  );
  const twitterProxy = { fetch: async () => new Response(JSON.stringify(guestTombstone)) };

  await app.request(
    new Request('https://api.fxtwitter.com/2/status/20', { headers: botHeaders }),
    undefined,
    { TwitterProxy: twitterProxy }
  );

  expect(urls.filter(url => url.hostname === 'relay.test')).toEqual([]);
});

test('a credential key that cannot decrypt the bundle falls back to the guest API', async () => {
  setTwitterProxyRuntime({
    ...workerProxyRuntime,
    initCredentials: async () => {
      throw new Error('Unable to decrypt credentials');
    },
    hasBundledEncryptedCredentials: () => true,
    hasDecryptedCredentials: () => false
  });
  stubGuestApi(() => fixture);

  const response = await app.request(
    new Request('https://api.fxtwitter.com/2/status/20', { headers: botHeaders }),
    undefined,
    { CREDENTIAL_KEY: 'wrong-key' }
  );

  expect(response.status).toBe(200);
});

test('a credential bundle without X accounts still relays', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  setTwitterProxyRuntime({
    ...workerProxyRuntime,
    initCredentials: async () => {},
    hasBundledEncryptedCredentials: () => true,
    hasDecryptedCredentials: () => false
  });
  const guestTokens: (string | null)[] = [];
  stubGuestApi((url, init) => {
    if (url.hostname === 'relay.test') return relayedThreadFixture;
    guestTokens.push(new Headers(init?.headers).get('x-guest-token'));
    return guestTombstone;
  });

  const response = await app.request(
    new Request('https://api.fxtwitter.com/2/thread/20', { headers: botHeaders }),
    undefined,
    { CREDENTIAL_KEY: 'key' }
  );

  expect(response.status).toBe(200);
  // The guest path activates a real guest token instead of sending a made-up one.
  expect(guestTokens).toEqual(['1']);
});

test('a relayed author without a join date is accepted', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const status = relayedThread.status;
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...status, author: { ...status.author, joined: '' } } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(200);
});

test('a relayed article keeps the content defaults the renderers need', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const coverMedia = {
    id: '1',
    media_key: '3_1',
    media_id: '1',
    media_info: {
      __typename: 'ApiImage',
      original_img_height: 1,
      original_img_width: 1,
      original_img_url: 'https://pbs.twimg.com/media/cover.jpg',
      color_info: { palette: [] }
    }
  };
  const article = {
    created_at: 'Tue Mar 21 20:50:14 +0000 2006',
    id: '1',
    title: 'Article',
    preview_text: 'Preview',
    cover_media: coverMedia,
    content: {},
    media_entities: []
  };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, article } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { article: { content: unknown } } };

  expect(body.status.article.content).toEqual({ blocks: [], entityMap: [] });
});

// The `media` facets FxEmbed gives a post's own media items, which card images don't get.
const ownMediaFacets = (items: { id?: string }[]) =>
  items.map((item, index) => ({
    type: 'media',
    indices: [index, index] as [number, number],
    id: item.id,
    display: 'pic.x.com/a',
    original: 'https://t.co/a',
    replacement: 'https://x.com/jack/status/20/photo/1'
  }));

const relayedVideo = {
  type: 'video',
  id: '9',
  url: 'https://video.twimg.com/large.mp4',
  thumbnail_url: 'https://pbs.twimg.com/thumb.jpg',
  duration: 60,
  width: 1280,
  height: 720,
  format: 'video/mp4',
  formats: [
    {
      container: 'mp4',
      codec: 'h264',
      url: 'https://video.twimg.com/small.mp4',
      bitrate: 2_000_000
    },
    {
      container: 'mp4',
      codec: 'h264',
      url: 'https://video.twimg.com/large.mp4',
      bitrate: 8_000_000
    }
  ]
};

test('a relayed video is picked for this request, under Telegram size limits', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const media = { all: [relayedVideo], videos: [relayedVideo] };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, media } }
      : guestTombstone
  );

  const response = await app.request(
    new Request('https://api.fxtwitter.com/2/status/20', {
      headers: { 'User-Agent': 'TelegramBot (like TwitterBot)' }
    }),
    undefined,
    {}
  );
  const body = (await response.json()) as {
    status: { media: { all: { url: string }[]; videos: { url: string }[] } };
  };

  // 8 Mbit/s for 60 s is about 57 MB, over Telegram's limit; 2 Mbit/s is about 14 MB.
  expect(body.status.media.videos[0].url).toBe('https://video.twimg.com/small.mp4');
  expect(body.status.media.all[0].url).toBe('https://video.twimg.com/small.mp4');
});

test("a relayed mosaic uses this instance's mosaic domain", async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const photo = (name: string) => ({
    type: 'photo',
    id: name,
    url: `https://pbs.twimg.com/media/${name}.jpg?name=orig`,
    width: 100,
    height: 100
  });
  const photos = [photo('first'), photo('second')];
  const media = {
    all: photos,
    photos,
    mosaic: {
      type: 'mosaic_photo',
      formats: {
        webp: 'https://mosaic.relay.test/webp/20/first/second',
        jpeg: 'https://mosaic.relay.test/jpeg/20/first/second'
      }
    }
  };
  const raw_text = { ...relayedThread.status.raw_text, facets: ownMediaFacets(photos) };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, media, raw_text } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as {
    status: { media: { mosaic: { formats: { jpeg: string } } } };
  };

  expect(body.status.media.mosaic.formats.jpeg).toMatch(/^https:\/\/mosaic\.fxtwitter\.com\//);
});

// A visible post whose quoted post X hides from logged-out users.
const guestPostWithHiddenQuote = {
  data: {
    tweetResult: {
      result: {
        ...fixture.data.tweetResult.result,
        quoted_status_result: { result: { __typename: 'TweetTombstone' } }
      }
    }
  }
};

// The hidden quote as X names it on the quoting post.
const guestPostWithNamedHiddenQuote = structuredClone(guestPostWithHiddenQuote);
guestPostWithNamedHiddenQuote.data.tweetResult.result.legacy = {
  ...guestPostWithNamedHiddenQuote.data.tweetResult.result.legacy,
  quoted_status_id_str: '21'
} as never;

test('a post whose quote X hides from guests is fetched from the relay', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const quote = { ...relayedThread.status, id: '21', text: 'the hidden quote' };
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, quote } }
      : guestPostWithNamedHiddenQuote
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { quote: { id: string; text: string } } };

  expect(response.status).toBe(200);
  expect(body.status.quote).toMatchObject({ id: '21', text: 'the hidden quote' });
  expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual([
    '/2/status/20'
  ]);
});

test('a hidden quote the relay cannot see either keeps the guest answer', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const quote = {
    type: 'tombstone',
    provider: 'twitter',
    reason: 'unavailable',
    message: 'unavailable'
  };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, text: 'relayed', quote } }
      : guestPostWithNamedHiddenQuote
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { text: string } };

  expect(response.status).toBe(200);
  expect(body.status.text).toBe('just setting up my twttr');
});

test('a post with a hidden quote keeps the guest answer when the relay has no post', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? new Response(JSON.stringify({ code: 404, status: null, thread: null, author: null }), {
          status: 404
        })
      : guestPostWithNamedHiddenQuote
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { text: string; quote: { type: string } } };

  expect(response.status).toBe(200);
  expect(body.status.text).toBe('just setting up my twttr');
  expect(body.status.quote.type).toBe('tombstone');
});

test('a relayed video with unreadable formats is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const video = { ...relayedVideo, formats: [{ url: 5 }] };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? {
          ...relayedThread,
          status: { ...relayedThread.status, media: { all: [video], videos: [video] } }
        }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a relayed thread post with an unreadable join date is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const [first, ...rest] = relayedThreadFixture.thread;
  const thread = [{ ...first, author: { ...first.author, joined: 'not a date' } }, ...rest];
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? { ...relayedThreadFixture, thread } : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/thread/20');

  expect(response.status).toBe(404);
});

const relayedPhoto = (name: string) => ({
  type: 'photo' as const,
  id: name,
  url: `https://pbs.twimg.com/media/${name}.jpg?name=orig`,
  width: 100,
  height: 100
});

const relayedWithMedia = (media: { all?: { id?: string }[] }) =>
  ({
    ...relayedThread,
    status: {
      ...relayedThread.status,
      media: structuredClone(media),
      raw_text: { ...relayedThread.status.raw_text, facets: ownMediaFacets(media.all ?? []) }
    }
  }) as unknown as SocialThread;

test('Discord starts one thread lookup after a second on both video preview requests', async () => {
  vi.useFakeTimers();
  const timeouts = vi.spyOn(AbortSignal, 'timeout');
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const post = relayedWithMedia({ all: [relayedVideo, relayedPhoto('10')] });
  const calls: string[] = [];
  stubGuestApi(async url => {
    if (url.hostname !== 'relay.test') return guestTombstone;
    calls.push(url.pathname);
    if (url.pathname === '/2/status/20') {
      await new Promise(resolve => setTimeout(resolve, 2680));
      return relayMiss(unavailablePost);
    }
    await new Promise(resolve => setTimeout(resolve, 2070));
    return { ...post, thread: [post.status] };
  });

  const preview = async (url: string) => {
    calls.length = 0;
    const response = requestWithoutAccountProxy(url);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toEqual(['/2/status/20']);
    expect(timeouts.mock.lastCall).toEqual([3500]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(['/2/status/20', '/2/thread/20']);
    expect(timeouts.mock.lastCall).toEqual([4000]);
    await vi.advanceTimersByTimeAsync(2070);
    expect(calls).toHaveLength(2);
    return response;
  };
  const page = await preview('https://fxtwitter.com/jack/status/20/video/1');
  const snowcode = (await page.text()).match(/\/statuses\/(\d+)/)?.[1];
  expect(snowcode).toBeTruthy();
  const activity = await preview(`https://fxtwitter.com/api/v1/statuses/${snowcode}`);
  expect(await activity.json()).toMatchObject({
    media_attachments: [{ type: 'video', url: expect.stringContaining('large.mp4') }]
  });
});

test.each(['success', 'unavailable'])(
  'Discord handles a fast relay %s without a late request',
  async result => {
    vi.useFakeTimers();
    setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
    const urls = stubGuestApi(url => {
      if (url.hostname !== 'relay.test') return guestTombstone;
      if (url.pathname === '/2/thread/20') return relayedThreadFixture;
      return result === 'success' ? relayedThread : relayMiss(unavailablePost);
    });

    const page = await requestWithoutAccountProxy('https://fxtwitter.com/jack/status/20');
    expect(await page.text()).toContain(relayedThread.status.text);
    await vi.advanceTimersByTimeAsync(1000);
    expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual(
      result === 'success' ? ['/2/status/20'] : ['/2/status/20', '/2/thread/20']
    );
  }
);

test.each(['private', 'timeout'])(
  'Discord ignores an early thread on a status %s',
  async result => {
    vi.useFakeTimers();
    setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
    const urls = stubGuestApi(async url => {
      if (url.hostname !== 'relay.test') return guestTombstone;
      if (url.pathname === '/2/thread/20') return relayedThreadFixture;
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (result === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
      return relayMiss({ ...unavailablePost, reason: 'private' });
    });

    const page = requestWithoutAccountProxy('https://fxtwitter.com/jack/status/20');
    await vi.advanceTimersByTimeAsync(2000);
    expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual([
      '/2/status/20',
      '/2/thread/20'
    ]);
    expect(await (await page).text()).toContain('This post is unavailable');
  }
);

test('Discord cancels a pending thread quietly when the original lookup succeeds', async () => {
  vi.useFakeTimers();
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const cancelled = vi.fn();
  const report = vi.spyOn(console, 'error');
  stubGuestApi(async (url, init) => {
    if (url.hostname !== 'relay.test') return guestTombstone;
    if (url.pathname === '/2/thread/20') {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          cancelled();
          reject(init.signal?.reason);
        });
      });
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
    return relayedThread;
  });

  const page = requestWithoutAccountProxy('https://fxtwitter.com/jack/status/20');
  await vi.advanceTimersByTimeAsync(2000);
  expect(await (await page).text()).toContain(relayedThread.status.text);
  expect(cancelled).toHaveBeenCalledOnce();
  expect(report.mock.calls.filter(([message]) => String(message).includes('Relay'))).toEqual([]);
});

test('a Discordbot user agent alone does not start an early thread on the API', async () => {
  vi.useFakeTimers();
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(async url => {
    if (url.hostname !== 'relay.test') return guestTombstone;
    await new Promise(resolve => setTimeout(resolve, 2000));
    return relayedThread;
  });

  const response = requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  await vi.advanceTimersByTimeAsync(2000);
  expect((await response).status).toBe(200);
  expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual([
    '/2/status/20'
  ]);
});

test('a relayed GIF this request transcodes is shown like a photo', async () => {
  const gif = { ...relayedVideo, type: 'gif', id: '7' };
  const relayed = relayedWithMedia({ all: [gif], videos: [gif] });
  (relayed.status as APITwitterStatus).embed_card = 'player';
  const thread = await localizeRelayedMedia(relayed, {
    ...guestHost,
    shouldTranscodeGif: () => true
  });
  const status = thread.status as APITwitterStatus;

  expect(status.media.all?.[0]).toMatchObject({
    type: 'gif',
    transcode_url: expect.stringMatching(/^https:\/\/gif\.fxtwitter\.com\//)
  });
  expect(status.media.photos?.[0]).toBe(status.media.all?.[0]);
  expect(status.media.videos).toBeUndefined();
  expect(status.embed_card).toBe('summary_large_image');
});

test('a relayed GIF this request does not transcode stays a video', async () => {
  const gif = { ...relayedVideo, type: 'gif', id: '7' };
  const thread = await localizeRelayedMedia(
    relayedWithMedia({ all: [gif], videos: [gif] }),
    guestHost
  );
  const status = thread.status as APITwitterStatus;

  expect(status.media.videos?.[0]).toBe(status.media.all?.[0]);
  expect(status.media.photos).toBeUndefined();
  expect(status.embed_card).toBe('player');
});

test('relayed media lists that leave out what the post has are rebuilt from it', async () => {
  const thread = await localizeRelayedMedia(
    relayedWithMedia({ all: [relayedVideo], videos: [], photos: [] }),
    guestHost
  );
  const media = (thread.status as APITwitterStatus).media;

  expect(media.videos?.[0]).toBe(media.all?.[0]);
  expect(media.photos).toBeUndefined();
});

test('relayed photos keep their place in the media list', async () => {
  const photos = [relayedPhoto('first'), relayedPhoto('second')];
  const thread = await localizeRelayedMedia(
    relayedWithMedia({ all: [relayedVideo, ...photos], photos, videos: [relayedVideo] }),
    guestHost
  );
  const media = (thread.status as APITwitterStatus).media;

  expect(media.photos?.[0]).toBe(media.all?.[1]);
  expect(media.photos?.[1]).toBe(media.all?.[2]);
  expect(media.videos?.[0]).toBe(media.all?.[0]);
});

test('a relayed post gets a mosaic even when the relay sent none', async () => {
  const photos = [relayedPhoto('first'), relayedPhoto('second')];
  const thread = await localizeRelayedMedia(relayedWithMedia({ all: photos, photos }), guestHost);

  expect((thread.status as APITwitterStatus).media.mosaic?.formats.jpeg).toBe(
    'https://mosaic.fxtwitter.com/jpeg/20/first/second'
  );
});

test('relayed thread posts get no mosaic', async () => {
  const photos = [relayedPhoto('first'), relayedPhoto('second')];
  const media = { all: photos, photos, mosaic: { type: 'mosaic_photo', formats: {} } };
  const relayed = structuredClone(relayedThreadFixture) as unknown as SocialThread;
  // Another post in the thread, not the post itself.
  (relayed.thread![0] as APITwitterStatus).id = '21';
  (relayed.thread![0] as APITwitterStatus).media = structuredClone(media) as never;
  (relayed.thread![0] as APITwitterStatus).raw_text.facets = ownMediaFacets(photos);

  const thread = await localizeRelayedMedia(relayed, guestHost);

  expect((thread.thread![0] as APITwitterStatus).media.mosaic).toBeUndefined();
});

test("a relayed thread's entry for the post itself keeps the post's mosaic", async () => {
  const photos = [relayedPhoto('first'), relayedPhoto('second')];
  const relayed = structuredClone(relayedThreadFixture) as unknown as SocialThread;
  for (const status of [relayed.status, relayed.thread![0]] as APITwitterStatus[]) {
    status.media = { all: structuredClone(photos), photos: structuredClone(photos) } as never;
    status.raw_text.facets = ownMediaFacets(photos);
  }

  const thread = await localizeRelayedMedia(relayed, guestHost);

  expect((thread.status as APITwitterStatus).media.mosaic).toBeDefined();
  expect(thread.thread![0]).toBe(thread.status);
});

test('a relayed post gets no mosaic when no mosaic domain is set', async () => {
  const { mosaicDomainList } = getTwitterProviderEnv();
  setTwitterProviderEnv({ mosaicDomainList: [''] });
  try {
    const photos = [relayedPhoto('first'), relayedPhoto('second')];
    const thread = await localizeRelayedMedia(relayedWithMedia({ all: photos, photos }), guestHost);

    expect((thread.status as APITwitterStatus).media.mosaic).toBeUndefined();
  } finally {
    setTwitterProviderEnv({ mosaicDomainList });
  }
});

const guestPostWithBlankHiddenQuoteId = structuredClone(guestPostWithHiddenQuote);
guestPostWithBlankHiddenQuoteId.data.tweetResult.result.legacy = {
  ...guestPostWithBlankHiddenQuoteId.data.tweetResult.result.legacy,
  quoted_status_id_str: ''
} as never;

test.each([
  ['does not name', guestPostWithHiddenQuote],
  ['names with a blank id', guestPostWithBlankHiddenQuoteId]
])('a hidden quote X %s is not asked of the relay', async (_, guestPost) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const quote = { ...relayedThread.status, id: '21', text: 'the hidden quote' };
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, text: 'relayed', quote } }
      : guestPost
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { text: string } };

  expect(body.status.text).toBe('just setting up my twttr');
  expect(urls.filter(url => url.hostname === 'relay.test')).toEqual([]);
});

test('a relayed quote other than the hidden one keeps the guest answer', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const quote = { ...relayedThread.status, id: '22', text: 'some other post' };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, text: 'relayed', quote } }
      : guestPostWithNamedHiddenQuote
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { text: string } };

  expect(body.status.text).toBe('just setting up my twttr');
});

// A repost (id 30) of post 20, as X answers guests for it.
const guestRepostOf = (original: unknown) => {
  const { result } = fixture.data.tweetResult;
  return {
    data: {
      tweetResult: {
        result: {
          ...result,
          rest_id: '30',
          legacy: {
            ...result.legacy,
            id_str: '30',
            full_text: 'RT @jack: just setting up my twttr',
            retweeted_status_id_str: '20',
            retweeted_status_result: { result: original }
          }
        }
      }
    }
  };
};

test('a repost of a post X hides from guests is fetched from the relay', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedThread : guestRepostOf({ __typename: 'TweetTombstone' })
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/30');
  const body = (await response.json()) as { status: { id: string } };

  expect(response.status).toBe(200);
  expect(body.status.id).toBe('20');
  expect(urls.filter(url => url.hostname === 'relay.test').map(url => url.pathname)).toEqual([
    '/2/status/30'
  ]);
});

test('a repost of a post whose quote X hides from guests is fetched from the relay', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const quote = { ...relayedThread.status, id: '21', text: 'the hidden quote' };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, quote } }
      : guestRepostOf(guestPostWithNamedHiddenQuote.data.tweetResult.result)
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/30');
  const body = (await response.json()) as { status: { quote: { id: string } } };

  expect(response.status).toBe(200);
  expect(body.status.quote.id).toBe('21');
});

test.each([
  ['an avatar that is not a web link', { avatar_url: 'javascript:alert(1)' }],
  ['an avatar that breaks out of an attribute', { avatar_url: 'https://a.test/"><script>' }],
  ['a handle that is not an X handle', { screen_name: 'jack"><script>' }]
])('a relayed author with %s is rejected', async (_name, change) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const status = { ...relayedThread.status, author: { ...relayedThread.status.author, ...change } };
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? { ...relayedThread, status } : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test("a relayed author website's display text is not taken for a link", async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const website = { url: 'https://gbf.wiki/Cagliostro', display_url: 'gbf.wiki/Cagliostro_(Gr…' };
  const status = { ...relayedThread.status, author: { ...relayedThread.status.author, website } };
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? { ...relayedThread, status } : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(200);
});

test('a relayed article without a cover image is accepted', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const article = {
    created_at: 'Tue Mar 21 20:50:14 +0000 2006',
    id: '1',
    title: 'Article',
    preview_text: 'Preview',
    cover_media: {},
    content: { blocks: [], entityMap: [] },
    media_entities: []
  };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, article } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { article: { cover_media?: unknown } } };

  expect(response.status).toBe(200);
  expect(body.status.article.cover_media).toBeUndefined();
});

test('a credential bundle without X accounts confirms a guest miss past the edge cache', async () => {
  setTwitterProxyRuntime({
    ...workerProxyRuntime,
    initCredentials: async () => {},
    hasBundledEncryptedCredentials: () => true,
    hasDecryptedCredentials: () => false
  });
  const graphqlUrls = stubGuestApi(url =>
    url.searchParams.has('_') ? fixture : { data: { tweetResult: {} } }
  );

  const response = await app.request(
    new Request('https://api.fxtwitter.com/2/status/20', { headers: botHeaders }),
    undefined,
    { CREDENTIAL_KEY: 'key' }
  );

  expect(response.status).toBe(200);
  expect(graphqlUrls.map(url => url.searchParams.has('_'))).toEqual([false, true]);
});

test.each([
  [
    'a video entry without formats',
    {
      media: {
        all: [{ type: 'video', url: 'https://video.twimg.com/a.mp4', width: 1, height: 1 }]
      }
    }
  ],
  ['a video without a link', { media: { all: [{ ...relayedVideo, url: '' }] } }],
  [
    'a photo with unreadable alt text',
    { media: { all: [{ ...relayedPhoto('first'), altText: { text: 'alt' } }] } }
  ],
  [
    'a media format that is not a MIME type',
    { media: { all: [{ ...relayedVideo, format: 'video/mp4"/><script>' }] } }
  ],
  [
    'a negative poll percentage',
    {
      poll: {
        choices: [{ label: 'Yes', count: 1, percentage: -50 }],
        total_votes: 1,
        ends_at: '2006-03-21T20:50:14.000Z',
        time_left_en: 'Final results'
      }
    }
  ],
  [
    'a GIF whose alt text is not text',
    { media: { all: [{ ...relayedVideo, type: 'gif', altText: 5 }] } }
  ],
  [
    'an article post id that is not an id',
    {
      article: {
        created_at: 'Tue Mar 21 20:50:14 +0000 2006',
        id: '1',
        title: 'Article',
        preview_text: 'Preview',
        content: {
          blocks: [],
          entityMap: [
            {
              key: '0',
              value: { type: 'TWEET', mutability: 'Immutable', data: { tweetId: '1"><script>' } }
            }
          ]
        },
        media_entities: []
      }
    }
  ],
  ['a language tag that is not one', { lang: 'en_US!' }],
  ['a video without a thumbnail', { media: { all: [{ ...relayedVideo, thumbnail_url: null }] } }],
  [
    'a blank video rendition link',
    {
      media: {
        all: [
          {
            ...relayedVideo,
            formats: [{ container: 'mp4', url: '', bitrate: 9_000_000 }, ...relayedVideo.formats]
          }
        ]
      }
    }
  ],
  [
    'a link facet with markup',
    {
      raw_text: {
        ...relayedThread.status.raw_text,
        facets: [
          {
            type: 'url',
            indices: [0, 4],
            original: 'https://t.co/a',
            replacement: 'https://a.test/"><script>',
            display: 'a.test'
          }
        ]
      }
    }
  ]
])('a relayed post with %s is rejected', async (_name, change) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, ...change } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a relayed live broadcast keeps its stream and is listed once', async () => {
  const broadcast = {
    type: 'video',
    url: 'https://stream-test.fxembed.com/download.mp4?url=https%3A%2F%2Fstream.test',
    thumbnail_url: 'https://pbs.twimg.com/thumb.jpg',
    format: 'video/mp4',
    width: 1280,
    height: 720,
    duration: 0,
    formats: []
  };
  const thread = await localizeRelayedMedia(
    relayedWithMedia({ all: [broadcast], videos: [broadcast] }),
    guestHost
  );
  const media = (thread.status as APITwitterStatus).media;

  expect(media.videos).toHaveLength(1);
  expect(media.videos?.[0].url).toBe(broadcast.url);
  expect(media.videos?.[0]).toBe(media.all?.[0]);
});

test('a relayed thread with a post from another provider is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const thread = [
    ...relayedThreadFixture.thread,
    { type: 'tombstone', provider: 'bluesky', reason: 'unavailable', message: 'unavailable' }
  ];
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? { ...relayedThreadFixture, thread } : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/thread/20');

  expect(response.status).toBe(404);
});

test('a relayed link with an apostrophe is accepted', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const raw_text = {
    ...relayedThread.status.raw_text,
    facets: [
      {
        type: 'url',
        indices: [0, 4],
        original: 'https://t.co/a',
        replacement: "https://en.wikipedia.org/wiki/Ender's_Game",
        display: "en.wikipedia.org/wiki/Ender's_…"
      }
    ]
  };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, raw_text } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(200);
});

test("a relayed post without media takes its quote's card once the quote is localized", async () => {
  const gif = { ...relayedVideo, type: 'gif', id: '7' };
  const quote = {
    ...relayedThread.status,
    id: '21',
    embed_card: 'player',
    media: { all: [gif], videos: [gif] },
    raw_text: { ...relayedThread.status.raw_text, facets: ownMediaFacets([gif]) }
  };
  const relayed = {
    ...relayedThread,
    status: { ...relayedThread.status, embed_card: 'player', media: {}, quote }
  } as unknown as SocialThread;

  const thread = await localizeRelayedMedia(relayed, {
    ...guestHost,
    shouldTranscodeGif: () => true
  });
  const status = thread.status as APITwitterStatus;

  expect((status.quote as APITwitterStatus).embed_card).toBe('summary_large_image');
  expect(status.embed_card).toBe('summary_large_image');
});

test('a relayed video too large for Telegram in every quality shows its thumbnail', async () => {
  const video = { ...relayedVideo, duration: 600 };
  const thread = await localizeRelayedMedia(relayedWithMedia({ all: [video], videos: [video] }), {
    ...guestHost,
    request: {
      url: 'https://fxtwitter.com/jack/status/20',
      userAgent: 'TelegramBot (like TwitterBot)',
      isRelayRequest: false
    }
  });
  const status = thread.status as APITwitterStatus;

  // At 600 s, even 2 Mbit/s is about 143 MB, over Telegram's limit.
  expect(status.media.photos?.[0]).toMatchObject({
    type: 'photo',
    url: 'https://pbs.twimg.com/thumb.jpg?name=orig'
  });
  expect(status.media.photos?.[0]).toBe(status.media.all?.[0]);
  expect(status.media.videos).toBeUndefined();
  expect(status.embed_card).toBe('summary_large_image');
});

test("a relayed quote tombstone shows this instance's message", async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const quote = {
    type: 'tombstone',
    provider: 'twitter',
    reason: 'unavailable',
    message: '<script>alert(1)</script>'
  };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? { ...relayedThread, status: { ...relayedThread.status, quote } }
      : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');
  const body = (await response.json()) as { status: { quote: { message: string } } };

  expect(response.status).toBe(200);
  expect(body.status.quote.message).not.toContain('<');
});

test("a relayed link card's images get neither the large image card nor a mosaic", async () => {
  const photos = [relayedPhoto('first'), relayedPhoto('second')];
  const relayed = relayedWithMedia({ all: photos, photos });
  const status = relayed.status as APITwitterStatus;
  status.raw_text.facets = [];
  status.embed_card = 'tweet';

  const thread = await localizeRelayedMedia(relayed, guestHost);
  const localized = thread.status as APITwitterStatus;

  expect(localized.embed_card).toBe('tweet');
  expect(localized.media.mosaic).toBeUndefined();
  expect(localized.media.photos).toHaveLength(2);
});

test('a relayed video Telegram can only get as a playlist shows its thumbnail', async () => {
  const video = {
    ...relayedVideo,
    duration: 600,
    formats: [
      ...relayedVideo.formats,
      { container: 'm3u8', url: 'https://video.twimg.com/pl/playlist.m3u8' }
    ]
  };
  const thread = await localizeRelayedMedia(relayedWithMedia({ all: [video], videos: [video] }), {
    ...guestHost,
    request: {
      url: 'https://fxtwitter.com/jack/status/20',
      userAgent: 'TelegramBot (like TwitterBot)',
      isRelayRequest: false
    }
  });
  const media = (thread.status as APITwitterStatus).media;

  expect(media.photos?.[0]?.type).toBe('photo');
  expect(media.videos).toBeUndefined();
});

test('a GIF with no rendition to transcode shows its thumbnail as a photo', () => {
  const gif = processMedia({ ...guestHost, shouldTranscodeGif: () => true }, {
    type: 'animated_gif',
    id_str: '7',
    media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/a.jpg',
    original_info: { width: 100, height: 100 },
    ext_alt_text: 'alt',
    video_info: { duration_millis: 0, variants: [] }
  } as never);

  expect(gif).toMatchObject({ type: 'photo', id: '7', altText: 'alt' });
});

test('photos with a video thumbnail among them get no mosaic', async () => {
  const thumbnail = {
    ...relayedPhoto('thumb'),
    url: 'https://pbs.twimg.com/ext_tw_video_thumb/9/pu/img/a.jpg?name=orig'
  };
  const photos = [relayedPhoto('first'), thumbnail];
  const thread = await localizeRelayedMedia(relayedWithMedia({ all: photos, photos }), guestHost);
  const media = (thread.status as APITwitterStatus).media;

  expect(media.mosaic).toBeUndefined();
  expect(media.photos).toHaveLength(2);
});

const relayedArticleWithVideo = (mediaUrlHttps: string) => ({
  ...relayedThread,
  status: {
    ...relayedThread.status,
    article: {
      created_at: 'Tue Mar 21 20:50:14 +0000 2006',
      id: '1',
      title: 'Article',
      preview_text: 'Preview',
      content: { blocks: [], entityMap: [] },
      media_entities: [
        {
          id: '1',
          media_key: '7_1',
          media_id: '1',
          media_info: {
            __typename: 'ApiVideo',
            type: 'video',
            id: '1',
            id_str: '1',
            ext_alt_text: null,
            ext_media_color: { palette: [] },
            media_url: 'https://pbs.twimg.com/a.jpg',
            media_url_https: mediaUrlHttps,
            url: 'https://t.co/a',
            display_url: 'pic.x.com/a',
            expanded_url: 'https://x.com/jack/status/20/video/1',
            original_info: { height: 720, width: 1280 },
            sizes: { original: { h: 720, resize: 'fit', w: 1280 } },
            video_info: {
              aspect_ratio: [16, 9],
              duration_millis: 1000,
              variants: [
                {
                  bitrate: 2_000_000,
                  content_type: 'video/mp4',
                  url: 'https://video.twimg.com/a.mp4'
                }
              ]
            }
          }
        }
      ]
    }
  }
});

test.each([
  ['a readable fallback link is accepted', 'https://pbs.twimg.com/a.jpg', 200],
  [
    'a fallback link that breaks out of an attribute is rejected',
    'https://pbs.twimg.com/a.jpg"><script>',
    404
  ]
])('a relayed article video with %s', async (_name, mediaUrlHttps, status) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedArticleWithVideo(mediaUrlHttps) : guestTombstone
  );

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(status);
});

test.each([
  ['a readable link is accepted', 'https://video.twimg.com/a.mp4', 200],
  ['a link to another scheme is rejected', 'javascript:alert(1)', 404]
])(
  'a relayed article video with its renditions directly on it and %s',
  async (_name, variantUrl, status) => {
    setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
    const relayed = relayedArticleWithVideo('https://pbs.twimg.com/a.jpg');
    const mediaInfo: Record<string, unknown> = relayed.status.article.media_entities[0].media_info;
    delete mediaInfo.video_info;
    mediaInfo.variants = [{ bit_rate: 2_000_000, content_type: 'video/mp4', url: variantUrl }];
    stubGuestApi(url => (url.hostname === 'relay.test' ? relayed : guestTombstone));

    const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

    expect(response.status).toBe(status);
  }
);

test.each([
  [
    'directly on it, after a playlist',
    (mediaInfo: Record<string, unknown>) => {
      delete mediaInfo.video_info;
      mediaInfo.variants = [
        { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl/a.m3u8' },
        { bit_rate: 2_000_000, content_type: 'video/mp4', url: 'https://video.twimg.com/a.mp4' }
      ];
    },
    'a.mp4'
  ],
  [
    'nested, with an empty direct list',
    (mediaInfo: Record<string, unknown>) => {
      mediaInfo.variants = [];
    },
    'a.mp4'
  ],
  [
    'nested, after a playlist and under either bitrate name',
    (mediaInfo: Record<string, unknown>) => {
      mediaInfo.video_info = {
        aspect_ratio: [16, 9],
        duration_millis: 1000,
        variants: [
          { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl/a.m3u8' },
          { bitrate: 300_000, content_type: 'video/mp4', url: 'https://video.twimg.com/low.mp4' },
          { bit_rate: 2_000_000, content_type: 'video/mp4', url: 'https://video.twimg.com/a.mp4' }
        ]
      };
    },
    'a.mp4'
  ],
  [
    // Without an MP4 the playlist is still a video, where the image would not be.
    'only as a playlist',
    (mediaInfo: Record<string, unknown>) => {
      mediaInfo.video_info = {
        aspect_ratio: [16, 9],
        duration_millis: 1000,
        variants: [
          { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl/a.m3u8' }
        ]
      };
    },
    'a.m3u8'
  ]
])(
  'an activity for a relayed article video with its renditions %s plays its best one',
  async (_, layout, played) => {
    setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
    const relayed = relayedArticleWithVideo('https://pbs.twimg.com/a.jpg');
    layout(relayed.status.article.media_entities[0].media_info);
    Object.assign(relayed.status.article.content, {
      blocks: [
        {
          key: 'a',
          text: ' ',
          type: 'atomic',
          data: {},
          entityRanges: [{ key: 0, length: 1, offset: 0 }],
          inlineStyleRanges: []
        }
      ],
      entityMap: [
        {
          key: '0',
          value: {
            type: 'MEDIA',
            mutability: 'Immutable',
            data: {
              entityKey: '0',
              mediaItems: [{ localMediaId: '1', mediaCategory: 'AmplifyVideo', mediaId: '1' }]
            }
          }
        }
      ]
    });
    stubGuestApi(url => (url.hostname === 'relay.test' ? relayed : guestTombstone));

    // The activity id for post 20.
    const response = await requestWithoutAccountProxy(
      'https://fxtwitter.com/api/v1/statuses/6608666766545266'
    );
    const body = (await response.json()) as { media_attachments: { type: string; url: string }[] };

    expect(body.media_attachments).toEqual([
      expect.objectContaining({ type: 'video', url: expect.stringContaining(played) })
    ]);
  }
);

test('a relayed article video whose renditions are not a list is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const relayed = relayedArticleWithVideo('https://pbs.twimg.com/a.jpg');
  Object.assign(relayed.status.article.media_entities[0].media_info, { variants: {} });
  stubGuestApi(url => (url.hostname === 'relay.test' ? relayed : guestTombstone));

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test('a relayed article video with a rendition that is not one is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const relayed = relayedArticleWithVideo('https://pbs.twimg.com/a.jpg');
  Object.assign(relayed.status.article.media_entities[0].media_info, { variants: [null] });
  stubGuestApi(url => (url.hostname === 'relay.test' ? relayed : guestTombstone));

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

test.each([
  ['a plain link is accepted', 'https://example.com/page', 200],
  ['a link with markup is rejected', 'https://example.com/"><script>', 404],
  ['a link without a scheme is accepted', 'example.com/page', 200],
  ['a link to another scheme is rejected', 'javascript:alert(1)', 404],
  ['a link with a query is accepted', 'example.com/path?a=1&b=2', 200],
  ['a link with a leading space is rejected', ' javascript:alert(1)', 404],
  ['a link with a tab in its scheme is rejected', 'java\tscript:alert(1)', 404],
  ['a link starting with an entity is rejected', '&#106;avascript:alert(1)', 404],
  ['a link with an entity for its colon is rejected', 'javascript&#58;alert(1)', 404]
])('a relayed article link span with %s', async (_name, link, status) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const relayed = relayedArticleWithVideo('https://pbs.twimg.com/a.jpg');
  Object.assign(relayed.status.article.content, {
    blocks: [
      {
        key: 'a',
        text: link,
        type: 'unstyled',
        depth: 0,
        data: { urls: [{ fromIndex: 0, toIndex: link.length, text: link }] },
        entityRanges: [],
        inlineStyleRanges: []
      }
    ]
  });
  stubGuestApi(url => (url.hostname === 'relay.test' ? relayed : guestTombstone));

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(status);
});

test('a relayed link card video Telegram cannot play leaves the plain card', async () => {
  const video = { ...relayedVideo, duration: 600 };
  const relayed = relayedWithMedia({ all: [video], videos: [video] });
  const status = relayed.status as APITwitterStatus;
  // A link card's video, which has no media facet of the post's own.
  status.raw_text.facets = [];
  status.embed_card = 'player';

  const thread = await localizeRelayedMedia(relayed, {
    ...guestHost,
    request: {
      url: 'https://fxtwitter.com/jack/status/20',
      userAgent: 'TelegramBot (like TwitterBot)',
      isRelayRequest: false
    }
  });

  expect((thread.status as APITwitterStatus).embed_card).toBe('tweet');
});

test('a repost naming its hidden original only on the plural wrapper is fetched from the relay', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const { result } = fixture.data.tweetResult;
  const repost = {
    data: {
      tweetResult: {
        result: {
          ...result,
          rest_id: '30',
          legacy: {
            ...result.legacy,
            id_str: '30',
            full_text: 'RT @jack: just setting up my twttr',
            retweeted_status_results: {
              rest_id: '20',
              result: { __typename: 'TweetTombstone' }
            }
          }
        }
      }
    }
  };
  stubGuestApi(url => (url.hostname === 'relay.test' ? relayedThread : repost));

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/30');
  const body = (await response.json()) as { status: { id: string } };

  expect(response.status).toBe(200);
  expect(body.status.id).toBe('20');
});

test('a relayed article link span whose text is not text is rejected', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const relayed = relayedArticleWithVideo('https://pbs.twimg.com/a.jpg');
  Object.assign(relayed.status.article.content, {
    blocks: [
      {
        key: 'a',
        text: 'link',
        type: 'unstyled',
        data: { urls: [{ fromIndex: 0, toIndex: 4, text: 5 }] },
        entityRanges: [],
        inlineStyleRanges: []
      }
    ]
  });
  stubGuestApi(url => (url.hostname === 'relay.test' ? relayed : guestTombstone));

  const response = await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(response.status).toBe(404);
});

const missingPostEnvelope = JSON.stringify({ code: 404, status: null, thread: null, author: null });

test.each([
  ['a missing post', 'log', 404, missingPostEnvelope],
  // An unknown route on an FxEmbed host, or a host that isn't one.
  ['an unknown route', 'error', 404, JSON.stringify({ code: 404, message: 'Not found' })],
  ['no envelope', 'error', 404, 'Not found'],
  ['rate limiting', 'error', 429, '{}']
] as const)('a relay answering %s is reported with console.%s', async (_, method, status, body) => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const report = vi.spyOn(console, method);
  stubGuestApi(url =>
    url.hostname === 'relay.test' ? new Response(body, { status }) : guestTombstone
  );

  await requestWithoutAccountProxy('https://api.fxtwitter.com/2/status/20');

  expect(report).toHaveBeenCalledWith(expect.stringContaining(`${status} for https://relay.test`));
});

test('a credential key that cannot decrypt the bundle is tried and reported once', async () => {
  const { ENCRYPTED_CREDENTIALS, CREDENTIALS_IV } = process.env;
  // A bundle that no key decrypts, and a well-formed 32-byte key.
  process.env.ENCRYPTED_CREDENTIALS = 'AAAAAAAAAAAAAAAAAAAAAAAA';
  process.env.CREDENTIALS_IV = 'AAAAAAAAAAAAAAAA';
  const key = 'A'.repeat(43);
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
  const report = vi.spyOn(console, 'error');
  try {
    await expect(initCredentials(key)).rejects.toThrow();
    await expect(initCredentials(key)).rejects.toThrow();

    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(
      report.mock.calls.filter(([message]) => String(message).includes('CREDENTIAL_KEY'))
    ).toHaveLength(1);
  } finally {
    process.env.ENCRYPTED_CREDENTIALS = ENCRYPTED_CREDENTIALS;
    process.env.CREDENTIALS_IV = CREDENTIALS_IV;
  }
});

test.each(['guest', 'hidden post', 'hidden quote'])(
  'Discord translates a Japanese reply and its parent within one preview deadline (%s)',
  async source => {
    const reply = structuredClone(replyFixture);
    const legacy = reply.data.tweetResult.result.legacy;
    legacy.lang = 'ja';
    legacy.full_text = 'チルノが1番好きです！！';
    legacy.display_text_range = [0, legacy.full_text.length];
    // The preview stops at the immediate parent even if it is itself a reply.
    const parent = structuredClone(japaneseParent);
    Object.assign(parent.data.tweetResult.result.legacy, {
      in_reply_to_screen_name: 'jack',
      in_reply_to_status_id_str: '20'
    });
    if (source !== 'guest') setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
    if (source === 'hidden quote') {
      // Only the relay has enough reply metadata to identify the parent for display.
      Object.assign(legacy, { in_reply_to_status_id_str: undefined, quoted_status_id_str: '22' });
      Object.assign(reply.data.tweetResult.result, {
        quoted_status_result: guestPostWithHiddenQuote.data.tweetResult.result.quoted_status_result
      });
    }
    const lookups: string[] = [];
    stubGuestApi(url => {
      if (url.hostname === 'gif.fxtwitter.com') return new Response(null, { status: 404 });
      if (url.hostname === 'relay.test') {
        return {
          ...relayedThread,
          status: {
            ...relayedThread.status,
            id: '991804',
            text: legacy.full_text,
            lang: legacy.lang,
            quote: source === 'hidden quote' ? { ...relayedThread.status, id: '22' } : undefined,
            replying_to: { screen_name: 'jack', status: '21' }
          }
        };
      }
      const { tweetId } = JSON.parse(url.searchParams.get('variables')!);
      lookups.push(tweetId);
      if (tweetId === '991804') return source === 'hidden post' ? guestTombstone : reply;
      return tweetId === '21' ? parent : fixture;
    });
    const page = await requestWithoutAccountProxy('https://fxtwitter.com/jack/status/991804?s=46');
    const snowcode = (await page.text()).match(/\/statuses\/(\d+)/)?.[1];
    expect(snowcode).toBeTruthy();

    // Each translation fits on its own, but together they'd take 9s of an 8.5s preview.
    vi.useFakeTimers();
    const run = vi.fn(async (_model: string, input: { messages: { content: string }[] }) => {
      await new Promise(resolve => setTimeout(resolve, 4500));
      const content =
        input.messages[1].content === legacy.full_text
          ? 'Cirno is my favorite!!'
          : 'Just started using Twitter';
      return { choices: [{ message: { content } }] };
    });
    const response = requestWithoutAccountProxy(
      `https://fxtwitter.com/api/v1/statuses/${snowcode}`,
      {
        AI: { run }
      }
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(4500);
    const { content } = (await (await response).json()) as { content: string };
    expect(lookups).toEqual(['991804', '991804', '21']);
    expect(content).toContain(
      '</b><br>Just started using Twitter</blockquote>Cirno is my favorite!!<br><br>' +
        '<blockquote><b>Japanese originals</b><br>' +
        '<b>jack</b> ツイッターを始めたばかり<br>' +
        `<b>jack</b> ${legacy.full_text}</blockquote>`
    );
    expect(content).not.toMatch(/Translated from|Original text/);
    if (source === 'hidden quote') expect(content).toContain('just setting up my twttr');
  }
);

const translatedReplyPreview = async (
  target: string,
  parent: { language: string; text: string; translation: string | null },
  reply: { language: string; text: string; translation: string }
) => {
  const posts = [structuredClone(japaneseParent), structuredClone(replyFixture)];
  for (const [index, { language, text, translation }] of [parent, reply].entries()) {
    const post = posts[index].data.tweetResult.result;
    post.core.user_results.result.legacy.name = index === 0 ? 'OUBAI' : '<Ado>';
    Object.assign(post.legacy, {
      lang: language,
      full_text: text,
      display_text_range: [0, text.length]
    });
    if (translation) {
      Object.assign(post, {
        grok_translated_post_with_availability: {
          is_available: true,
          data: { destination_language: target, translation }
        }
      });
    }
  }
  stubGuestApi(url => {
    if (!url.searchParams.has('variables')) return new Response(null, { status: 404 });
    return JSON.parse(url.searchParams.get('variables')!).tweetId === '991804'
      ? posts[1]
      : posts[0];
  });
  const code = encodeSnowcode({ i: '991804', l: target });
  const response = await requestWithoutAccountProxy(
    `https://fxtwitter.com/api/v1/statuses/${code}`
  );
  const { content } = (await response.json()) as { content: string };
  return content;
};

test('Discord groups Japanese variants, links the parent and shortens both parent texts', async () => {
  const content = await translatedReplyPreview(
    'de',
    { language: 'ja', text: 'あ'.repeat(310), translation: 'A'.repeat(310) },
    { language: 'ja-JP', text: '@jack チルノが好きです', translation: '@jack Ich mag Cirno' }
  );
  expect(
    content.startsWith(
      '<blockquote><b>↩ <a href="https://x.com/jack/status/21">OUBAI</a> ' +
        '(<a href="https://x.com/jack">@jack</a>)</b><br>' +
        'A'.repeat(299) +
        '…</blockquote><a href="https://x.com/jack">@jack</a> Ich mag Cirno'
    )
  ).toBe(true);
  expect(content).toContain(
    '<b>Originaltexte (Japanisch)</b><br><b>OUBAI</b> ' +
      'あ'.repeat(299) +
      '…<br><b>&lt;Ado&gt;</b> <a href="https://x.com/jack">@jack</a> チルノが好きです'
  );
  expect(content).not.toContain('Übersetzt aus');
});

test('Discord uses a region-neutral heading for Chinese originals from different regions', async () => {
  const content = await translatedReplyPreview(
    'en',
    { language: 'zh-HK', text: '你好', translation: 'Hello' },
    { language: 'zh-TW', text: '早安', translation: 'Good morning' }
  );
  expect(content).toContain(
    'Hello</blockquote>Good morning<br><br><blockquote><b>Chinese originals</b>'
  );
});

test.each([
  { source: 'ko', text: '안녕하세요', parentTranslation: 'Good day' },
  { source: 'ja', text: 'こんにちは', parentTranslation: null }
])(
  'Discord keeps individual labels for a $source reply with parent translation $parentTranslation',
  async ({ source, text, parentTranslation }) => {
    const content = await translatedReplyPreview(
      'en',
      { language: 'ja', text: 'おはよう', translation: parentTranslation },
      { language: source, text, translation: 'Hello' }
    );
    expect(content).toContain('おはよう</blockquote><b>📑 Translated from');
    expect(content).toContain(
      `Hello<br><br><blockquote><b>Original text</b><br>${text}</blockquote>`
    );
    if (parentTranslation) {
      expect(content).toContain('Translated from Japanese');
      expect(content).toContain('Translated from Korean');
    }
  }
);

test.each([
  { source: 'visible quote', requested: false, relayCalls: 0 },
  { source: 'hidden quote', requested: false, relayCalls: 0 },
  { source: 'hidden parent', requested: false, relayCalls: 1 },
  { source: 'hidden quote', requested: true, relayCalls: 1 }
])(
  'Discord translates only the parent text it displays ($source, requested=$requested)',
  async ({ source, requested, relayCalls }) => {
    setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
    const parent = structuredClone(japaneseParent);
    const text = parent.data.tweetResult.result.legacy.full_text;
    Object.assign(parent.data.tweetResult.result.legacy, { quoted_status_id_str: '22' });
    Object.assign(parent.data.tweetResult.result, {
      quoted_status_result:
        source === 'hidden quote'
          ? guestTombstone.data.tweetResult
          : youtubeFixture.data.tweetResult
    });
    const urls = stubGuestApi(url => {
      if (url.hostname === 'relay.test') {
        return {
          ...relayedThread,
          status: {
            ...relayedThread.status,
            id: '21',
            lang: 'ja',
            text,
            translation: {
              text: 'Gerade erst mit Twitter angefangen',
              source_lang: 'ja',
              source_lang_en: 'Japanese',
              target_lang: 'de',
              provider: 'grok'
            },
            quote: { ...relayedThread.status, id: '22', lang: 'ja', text: '引用されたポスト' }
          }
        };
      }
      if (!url.searchParams.has('variables')) return new Response(null, { status: 404 });
      if (JSON.parse(url.searchParams.get('variables')!).tweetId === '991804') return replyFixture;
      return source === 'hidden parent' ? guestTombstone : parent;
    });
    // For an explicit language the relay may be the instance's only translator.
    const run = vi.fn(workersAI.AI.run);
    const code = encodeSnowcode({ i: '991804', ...(requested ? { l: 'de' } : { l: 'en', a: 1 }) });
    const response = await requestWithoutAccountProxy(
      `https://fxtwitter.com/api/v1/statuses/${code}`,
      requested ? {} : { AI: { run } }
    );
    const { content } = (await response.json()) as { content: string };
    const relays = urls.filter(url => url.hostname === 'relay.test');
    expect(relays).toHaveLength(relayCalls);
    if (requested) expect(relays[0].searchParams.get('lang')).toBe('de');
    expect(content).toContain(
      requested ? 'Gerade erst mit Twitter angefangen' : 'Just started using Twitter'
    );
    expect(content).toContain(text);
    expect(content).not.toContain('引用されたポスト');
    expect(run).toHaveBeenCalledTimes(requested ? 0 : 1);
  }
);

test.each(['jack', undefined])(
  'Discord translates the parent while a hidden quote waits for the relay (guest handle %s)',
  async handle => {
    setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
    const reply = structuredClone(guestPostWithHiddenQuote);
    Object.assign(reply.data.tweetResult.result.legacy, {
      in_reply_to_screen_name: handle,
      in_reply_to_status_id_str: '21',
      quoted_status_id_str: '22'
    });
    const relay = Promise.withResolvers<Response>();
    const urls = stubGuestApi(url => {
      if (url.hostname === 'gif.fxtwitter.com') return new Response(null, { status: 404 });
      if (url.hostname === 'relay.test') return relay.promise;
      return JSON.parse(url.searchParams.get('variables')!).tweetId === '20'
        ? reply
        : japaneseParent;
    });
    const run = vi.fn(workersAI.AI.run);
    const code = encodeSnowcode({ i: '20', l: 'en', a: 1 });
    const response = requestWithoutAccountProxy(`https://fxtwitter.com/api/v1/statuses/${code}`, {
      AI: { run }
    });
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(urls.some(url => url.hostname === 'relay.test')).toBe(true);
    } finally {
      relay.resolve(
        Response.json({
          ...relayedThread,
          status: {
            ...relayedThread.status,
            quote: { ...relayedThread.status, id: '22', text: 'the hidden quote' },
            replying_to: { screen_name: 'jack', status: '21' }
          }
        })
      );
    }
    const { content } = (await (await response).json()) as { content: string };
    expect(content).toContain('Just started using Twitter');
    expect(content).toContain('the hidden quote');
    expect(run).toHaveBeenCalledOnce();
  }
);

test('an automatic translation does not ask the relay to translate', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test' ? relayedThread : guestTombstone
  );

  await requestWithoutAccountProxy('https://o.fxtwitter.com/jack/status/20');
  await requestWithoutAccountProxy('https://o.fxtwitter.com/jack/status/20/de');

  expect(
    urls.filter(url => url.hostname === 'relay.test').map(url => url.searchParams.get('lang'))
  ).toEqual([null, 'de']);
});

test('a visible post keeps its automatic translation when the relay recovers its hidden quote', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const guestPost = structuredClone(guestPostWithNamedHiddenQuote);
  guestPost.data.tweetResult.result.legacy = {
    ...guestPost.data.tweetResult.result.legacy,
    lang: 'ja',
    full_text: 'ツイッターを始めたばかり',
    display_text_range: [0, 12]
  } as never;
  const quote = { ...relayedThread.status, id: '21', text: 'the hidden quote' };
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? {
          ...relayedThread,
          status: { ...relayedThread.status, text: 'ツイッターを始めたばかり', lang: 'ja', quote }
        }
      : guestPost
  );

  const html = await (
    await requestWithoutAccountProxy('https://o.fxtwitter.com/jack/status/20', workersAI)
  ).text();

  expect(urls.find(url => url.hostname === 'relay.test')?.searchParams.get('lang')).toBeNull();
  expect(urls.some(url => url.pathname.endsWith('/2/grok/translation.json'))).toBe(false);
  expect(html).toContain('the hidden quote');
  expect(html).toContain('Just started using Twitter');
});

test('relayed translations are kept only when the link asks for a language', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const translation = (text: string) => ({
    text,
    source_lang: 'ja',
    source_lang_en: 'Japanese',
    target_lang: 'de',
    provider: 'polyglot'
  });
  const quote = {
    ...relayedThreadFixture.status,
    id: '21',
    text: 'the quote',
    translation: translation('relayed quote translation'),
    quote: {
      ...relayedThreadFixture.status,
      id: '19',
      text: 'the nested quote',
      translation: translation('relayed nested translation')
    }
  };
  const status = {
    ...relayedThreadFixture.status,
    quote,
    translation: translation('relayed status translation')
  };
  stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? {
          ...relayedThreadFixture,
          status,
          thread: [
            {
              ...relayedThreadFixture.status,
              id: '19',
              translation: translation('relayed thread translation')
            },
            status
          ]
        }
      : guestTombstone
  );

  const relayedTranslations = async (url: string) => {
    const body = await (await requestWithoutAccountProxy(url)).text();
    return ['status', 'quote', 'nested', 'thread'].filter(part =>
      body.includes(`relayed ${part} translation`)
    );
  };

  expect(await relayedTranslations('https://api.fxtwitter.com/2/thread/20')).toEqual([]);
  expect(await relayedTranslations('https://o.fxtwitter.com/jack/status/20')).toEqual([]);
  expect(await relayedTranslations('https://o.fxtwitter.com/jack/status/20/original')).toEqual([]);
  expect(await relayedTranslations('https://api.fxtwitter.com/2/thread/20?lang=de')).toEqual([
    'status',
    'quote',
    'nested',
    'thread'
  ]);
  expect(await relayedTranslations('https://o.fxtwitter.com/jack/status/20/de')).toEqual([
    'status',
    'quote'
  ]);
});

test('a Discord player fallback keeps the quote the relay recovered on the first fetch', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  // A visible Japanese post linking a YouTube video, quoting a post X hides from guests.
  const guestPost = structuredClone(youtubeFixture);
  guestPost.data.tweetResult.result = {
    ...guestPost.data.tweetResult.result,
    quoted_status_result: { result: { __typename: 'TweetTombstone' } },
    legacy: { ...guestPost.data.tweetResult.result.legacy, quoted_status_id_str: '21' }
  } as never;
  const quote = { ...relayedThread.status, id: '21', text: 'the hidden quote' };
  let relayAnswers = 0;
  stubGuestApi(url => {
    if (url.hostname === 'relay.test') {
      /* The translated refetch finds the relay unavailable, so only the first fetch carries the
         quote */
      relayAnswers += 1;
      return relayAnswers === 1
        ? {
            ...relayedThread,
            status: {
              ...relayedThread.status,
              id: '22',
              text: guestPost.data.tweetResult.result.legacy.full_text,
              lang: 'ja',
              media: {
                external: {
                  type: 'video',
                  url: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
                  height: 720,
                  width: 1280
                }
              },
              quote
            }
          }
        : new Response('', { status: 503 });
    }
    return guestPost;
  });

  const html = await (
    await requestWithoutAccountProxy('https://fxtwitter.com/jack/status/22', workersAI)
  ).text();
  const description = html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? '';

  expect(html).not.toMatch(/application\/activity\+json/);
  expect(relayAnswers).toBe(2);
  expect(description).toMatch(/the hidden quote/);
  expect(description).toMatch(/Just started using Twitter/);
});

test('a post and quote recovered from the relay are translated with Workers AI', async () => {
  setTwitterProviderEnv({ relayApiRoot: 'https://relay.test' });
  const quote = { ...relayedThread.status, id: '21', text: '引用されたポスト', lang: 'ja' };
  const urls = stubGuestApi(url =>
    url.hostname === 'relay.test'
      ? {
          ...relayedThread,
          status: { ...relayedThread.status, text: '隠されたポスト', lang: 'ja', quote }
        }
      : guestTombstone
  );
  const run = vi.fn(async (_model: string, input: { messages: { content: string }[] }) => ({
    choices: [{ message: { role: 'assistant', content: `EN ${input.messages[1].content}` } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  }));

  const html = await (
    await requestWithoutAccountProxy('https://o.fxtwitter.com/jack/status/20', { AI: { run } })
  ).text();

  expect(urls.find(url => url.hostname === 'relay.test')?.searchParams.get('lang')).toBeNull();
  expect(run).toHaveBeenCalledTimes(2);
  expect(html).toContain('EN 隠されたポスト');
  expect(html).toContain('EN 引用されたポスト');

  await requestWithoutAccountProxy('https://o.fxtwitter.com/jack/status/20/original', {
    AI: { run }
  });
  expect(run).toHaveBeenCalledTimes(2);
});
