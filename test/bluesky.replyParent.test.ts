import { afterEach, expect, test, vi } from 'vitest';
import { app } from '../src/worker';
import { encodeSnowcode } from '../src/helpers/snowcode';
import threadSingle from './fixtures/bluesky/thread-single.json';

afterEach(() => vi.restoreAllMocks());

const reply = {
  ...threadSingle.thread.post,
  uri: 'at://did:plc:test222/app.bsky.feed.post/rkeyreply',
  cid: 'bafycidreply',
  author: { ...threadSingle.thread.post.author, did: 'did:plc:test222', handle: 'replier.test' },
  record: {
    ...threadSingle.thread.post.record,
    text: 'This is the reply',
    reply: {
      root: { uri: threadSingle.thread.post.uri, cid: threadSingle.thread.post.cid },
      parent: { uri: threadSingle.thread.post.uri, cid: threadSingle.thread.post.cid }
    }
  }
};

/* Serves getPostThread for the reply with `parent` as its parent node */
const mockReplyThread = (parent: unknown) => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('app.bsky.feed.getPostThread')) {
      return Response.json({
        thread: { $type: 'app.bsky.feed.defs#threadViewPost', post: reply, parent }
      });
    }
    if (url.includes('app.bsky.actor.getProfiles')) {
      return Response.json({
        profiles: [{ did: 'did:plc:test111', handle: 'author.test', displayName: 'Author' }]
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
};

const activityContent = async () => {
  const snowcode = encodeSnowcode({ i: 'rkeyreply', h: 'replier.test' });
  const response = await app.request(`https://fxbsky.app/api/v1/statuses/${snowcode}`, {
    headers: { 'User-Agent': 'Discordbot/2.0' }
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
};

test('Bluesky activity reply shows its parent, shortened, above it', async () => {
  const longText = 'word '.repeat(100).trim();
  mockReplyThread({
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: {
      ...threadSingle.thread.post,
      record: { ...threadSingle.thread.post.record, text: longText }
    }
  });
  const content = await activityContent();
  expect(content).toMatch(
    /^<blockquote><b>↩ <a href="https:\/\/bsky\.app\/profile\/author\.test\/post\/rkeymain">Author<\/a> /
  );
  const parentText = content.match(/<br>︀<br>([^<]*)<\/blockquote>/)?.[1];
  expect(parentText?.endsWith('…')).toBe(true);
  expect(parentText?.length).toBeLessThanOrEqual(300);
  expect(content.indexOf('</blockquote>')).toBeLessThan(content.indexOf('This is the reply'));
});

test('Bluesky activity reply drops a link cut off by shortening the parent', async () => {
  const text = `${'word '.repeat(57)}https://example.com/a/long/path/that/would/be/cut`;
  mockReplyThread({
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: { ...threadSingle.thread.post, record: { ...threadSingle.thread.post.record, text } }
  });
  const content = await activityContent();
  expect(content).not.toMatch(/example\.com/);
  expect(content).toMatch(/word…<\/blockquote>/);
});

test('Bluesky activity reply keeps a mention that ends right at the cut', async () => {
  const text = `${'word '.repeat(58)}ab @alice, and more text after the limit`;
  mockReplyThread({
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: { ...threadSingle.thread.post, record: { ...threadSingle.thread.post.record, text } }
  });
  const content = await activityContent();
  expect(content).toMatch(/@alice<\/a>…<\/blockquote>/);
});

test('Bluesky activity reply drops a link cut just before a parenthesis in it', async () => {
  const text = `${'word '.repeat(51)}words https://en.wikipedia.org/wiki/Mercury_(planet) more`;
  mockReplyThread({
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: { ...threadSingle.thread.post, record: { ...threadSingle.thread.post.record, text } }
  });
  const content = await activityContent();
  expect(content).not.toMatch(/wikipedia/);
  expect(content).toMatch(/words…<\/blockquote>/);
});

test('Bluesky activity reply keeps a mention followed by a colon at the cut', async () => {
  const text = `${'word '.repeat(58)}ab @alice: and more text after the limit`;
  mockReplyThread({
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: { ...threadSingle.thread.post, record: { ...threadSingle.thread.post.record, text } }
  });
  const content = await activityContent();
  expect(content).toMatch(/@alice<\/a>…<\/blockquote>/);
});

test('Bluesky activity reply drops a cut link glued to a mention, keeping the mention', async () => {
  const text = `${'word '.repeat(53)}abcde @alice:https://example.com/a/b more`;
  mockReplyThread({
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: { ...threadSingle.thread.post, record: { ...threadSingle.thread.post.record, text } }
  });
  const content = await activityContent();
  expect(content).not.toMatch(/example\.com/);
  expect(content).toMatch(/@alice<\/a>:…<\/blockquote>/);
});

test('Bluesky activity reply keeps a complete link followed by a cut word', async () => {
  const text = `${'word '.repeat(53)}abcdefgh https://example.com/a,thanks for reading`;
  mockReplyThread({
    $type: 'app.bsky.feed.defs#threadViewPost',
    post: { ...threadSingle.thread.post, record: { ...threadSingle.thread.post.record, text } }
  });
  const content = await activityContent();
  expect(content).toMatch(
    /<a href="https:\/\/example\.com\/a">https:\/\/example\.com\/a<\/a>,tha…<\/blockquote>/
  );
});

test('Bluesky activity reply keeps embedding when its parent node is malformed', async () => {
  mockReplyThread({ $type: 'app.bsky.feed.defs#threadViewPost', post: null });
  const content = await activityContent();
  expect(content).toMatch(/^<sub>↩ /);
  expect(content).toMatch(/This is the reply/);
});

test('Bluesky activity reply to a blocked post says the parent is unavailable', async () => {
  mockReplyThread({
    $type: 'app.bsky.feed.defs#blockedPost',
    uri: threadSingle.thread.post.uri,
    blocked: true
  });
  const content = await activityContent();
  expect(content).toMatch(/^<blockquote><b>↩ .*<\/b><br><i>[^<]+<\/i><\/blockquote>/);
});

test('Bluesky activity reply to a deleted post says the parent is gone', async () => {
  mockReplyThread({
    $type: 'app.bsky.feed.defs#notFoundPost',
    uri: threadSingle.thread.post.uri,
    notFound: true
  });
  const content = await activityContent();
  expect(content).toMatch(
    /^<blockquote><b>↩ <a href="https:\/\/bsky\.app\/profile\/author\.test\/post\/rkeymain">Author \(@author\.test\)<\/a><\/b><br><i>[^<]+<\/i><\/blockquote>/
  );
  expect(content).toMatch(/This is the reply/);
});
