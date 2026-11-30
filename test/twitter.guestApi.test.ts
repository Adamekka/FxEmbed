import { afterEach, expect, test, vi } from 'vitest';
import { fetchByRestId } from '@fxembed/atmosphere/providers/twitter/conversation';
import type { TwitterBuildHost } from '@fxembed/atmosphere/providers/twitter/build-host';
import { app } from '../src/worker';
import { Strings } from '../src/strings';
import { botHeaders } from './helpers/data';
import fixture from './mocks/TweetResultByRestId/20.json';

afterEach(() => {
  vi.unstubAllGlobals();
});

// No account proxy or credential key, so requests take the guest API path.
const guestHost: TwitterBuildHost = { t: key => key };

const stubGuestApi = (respond: (url: URL) => unknown) => {
  const graphqlUrls: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith('/guest/activate.json')) {
        return new Response(JSON.stringify({ guest_token: '1' }));
      }
      graphqlUrls.push(url);
      const answer = respond(url);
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
const requestWithoutAccountProxy = (url: string) =>
  app.request(new Request(url, { method: 'GET', headers: botHeaders }), undefined, {});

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
