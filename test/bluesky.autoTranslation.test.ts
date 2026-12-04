import { afterEach, expect, test, vi } from 'vitest';
import { app } from '../src/worker';
import { decodeSnowcode } from '../src/helpers/snowcode';
import threadMultiImage from './fixtures/bluesky/thread-multi-image.json';

/* The activity embed snowcode below needs component embeds (which replace it) turned off */
vi.mock('../src/experiments', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/experiments')>();
  return {
    ...actual,
    experimentCheck: (experiment: import('../src/experiments').Experiment, condition = true) =>
      experiment !== actual.Experiment.COMPONENT_EMBED &&
      actual.experimentCheck(experiment, condition)
  };
});

afterEach(() => vi.restoreAllMocks());

/* A Japanese post; Polyglot answers every translation request */
const mockJapaneseThread = () => {
  const thread = structuredClone(threadMultiImage);
  thread.thread.post.record = { ...thread.thread.post.record, text: '猫の写真', langs: ['ja'] };
  const urls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = typeof input === 'string' ? input : input.url;
    urls.push(url);
    if (url.includes('app.bsky.feed.getPostThread')) return Response.json(thread);
    if (url.includes('app.bsky.actor.getProfiles')) return Response.json({ profiles: [] });
    if (url.includes('mosaic.fxbsky.app')) return Response.json({ ok: true });
    if (url.endsWith('/translate')) {
      return Response.json({ translated_text: 'Cat photos', source_lang: 'ja', provider: 'test' });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  return urls;
};

const translationRequests = (urls: string[]) => urls.filter(url => url.endsWith('/translate'));

test('Bluesky embeds do not translate automatically', async () => {
  const urls = mockJapaneseThread();
  const classic = await app.request('https://fxbsky.app/profile/pics.test/post/rkeypics', {
    headers: { 'User-Agent': 'Twitterbot' }
  });
  const html = await classic.text();
  expect(html).not.toContain('Cat photos');
  expect(html).not.toContain('📑');

  const activity = await app.request('https://fxbsky.app/profile/pics.test/post/rkeypics', {
    headers: { 'User-Agent': 'Discordbot/2.0' }
  });
  const snowcode = (await activity.text()).match(/\/statuses\/(\d+)/)?.[1] ?? '';
  const decoded = decodeSnowcode(snowcode);
  expect(decoded.l).toBeUndefined();
  expect(decoded.a).toBeUndefined();

  expect(translationRequests(urls)).toEqual([]);
});

test('Bluesky embeds translate when the link names a language', async () => {
  const urls = mockJapaneseThread();
  const response = await app.request('https://fxbsky.app/profile/pics.test/post/rkeypics/en', {
    headers: { 'User-Agent': 'Twitterbot' }
  });
  expect(await response.text()).toContain('Cat photos');
  expect(translationRequests(urls)).toHaveLength(1);
});
