import { afterEach, describe, expect, test, vi } from 'vitest';
import { app } from '../src/worker';
import { exceedsActivityEmbed } from '../src/embed/activityLimits';
import type { ComponentEmbedPayload } from '../src/embed/components';
import type { APIStatus } from '../src/types/apiStatus';
import harness from './helpers/harness';

const DISCORD = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';

/** Serves the mock posts with other text, so any of them can be a long one. The worker picks between
    X's queries at random, so the text is replaced wherever a post is in the response. */
const withTexts = (texts: Record<string, string>) => ({
  ...harness,
  TwitterProxy: {
    fetch: async (request: string) => {
      const response = await harness.TwitterProxy.fetch(request);
      return new Response(
        JSON.stringify(await response.json(), (_key, value) => {
          const text = texts[value?.rest_id];
          return text !== undefined && value.legacy?.full_text !== undefined
            ? {
                ...value,
                legacy: { ...value.legacy, full_text: text, display_text_range: [0, text.length] }
              }
            : value;
        })
      );
    }
  }
});

const embed = async (path: string, texts: Record<string, string>, userAgent = DISCORD) => {
  const response = await app.request(
    `https://fxtwitter.com${path}`,
    { headers: { 'User-Agent': userAgent } },
    withTexts(texts)
  );
  const html = await response.text();
  const json = html.match(/<script id="discord:component-embed"[^>]*>(.*?)<\/script>/s)?.[1];
  const payload = json ? (JSON.parse(json) as ComponentEmbedPayload) : null;
  return {
    hasActivity: html.includes('application/activity+json'),
    texts: payload?.component.components.flatMap(component =>
      'content' in component ? [component.content] : []
    )
  };
};

const longPost = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join('\n');

afterEach(() => vi.restoreAllMocks());

describe('long posts in Discord', () => {
  test('a long post gets a component embed in front of the activity embed', async () => {
    const { hasActivity, texts } = await embed('/jack/status/20', { 20: longPost });
    expect(texts).toContain(longPost);
    expect(hasActivity).toBe(true);
  });

  test('a short post keeps the activity embed alone', async () => {
    const { hasActivity, texts } = await embed('/jack/status/20', {});
    expect(texts).toBeUndefined();
    expect(hasActivity).toBe(true);
  });

  test('other apps and links that ask for another embed are left alone', async () => {
    expect((await embed('/jack/status/20', { 20: longPost }, 'TelegramBot')).texts).toBeUndefined();
    const old = await app.request(
      'https://o.fxtwitter.com/jack/status/20',
      { headers: { 'User-Agent': DISCORD } },
      withTexts({ 20: longPost })
    );
    expect(await old.text()).not.toContain('discord:component-embed');
  });

  test('a long post in another language is translated', async () => {
    const original = 'ツイッターを始めたばかりです。'.repeat(20);
    const { texts } = await embed('/jack/status/21', { 21: original });
    const body = texts?.find(text => text.includes('Translated from Japanese'));
    expect(body).toContain('Just started using Twitter');
    expect(body).toContain(original);
  });

  test('a long reply shows the post it answers, translated', async () => {
    const { texts } = await embed('/jack/status/991804', { 991804: longPost });
    const parent = texts?.findIndex(text => text.startsWith('> **↩')) ?? -1;
    expect(texts?.[parent]).toContain('Just started using Twitter');
    expect(texts?.[parent]).toContain('ツイッターを始めたばかり');
    expect(texts?.[parent + 1]).toContain('Line 30');
  });

  test('a reply that fits once its parent is known keeps the activity embed', async () => {
    const text = 'a'.repeat(600);
    const { hasActivity, texts } = await embed('/jack/status/991804', { 991804: text });
    expect(texts).toBeUndefined();
    expect(hasActivity).toBe(true);
    /* The parent's own text and translation are what makes this one too long */
    const parent = 'ツイッターを始めたばかりです。'.repeat(10);
    expect((await embed('/jack/status/991804', { 991804: text, 21: parent })).texts).toBeDefined();
  });

  test('a post that only its missing translation would make too long keeps the activity embed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const environment = withTexts({ 21: '短い投稿です。'.repeat(20) });
    let translations = 0;
    const response = await app.request(
      'https://fxtwitter.com/jack/status/21',
      { headers: { 'User-Agent': DISCORD } },
      {
        ...environment,
        TwitterProxy: {
          fetch: async (request: string) => {
            if (new URL(request).pathname.endsWith('/2/grok/translation.json')) {
              translations++;
              return new Response('{}', { status: 500 });
            }
            return environment.TwitterProxy.fetch(request);
          }
        }
      }
    );
    const html = await response.text();
    /* It was long enough by the estimate to look up its translation */
    expect(translations).toBeGreaterThan(0);
    expect(html).toContain('application/activity+json');
    expect(html).not.toContain('discord:component-embed');
  });

  test('a long post still embeds when its second lookup fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = 'ツイッターを始めたばかりです。'.repeat(30);
    const environment = withTexts({ 21: original });
    let delivered = false;
    let failures = 0;
    const response = await app.request(
      'https://fxtwitter.com/jack/status/21',
      { headers: { 'User-Agent': DISCORD } },
      {
        ...environment,
        TwitterProxy: {
          fetch: async (request: string) => {
            /* The first lookup can take several queries, so X only goes down once it has the post */
            if (delivered) {
              failures++;
              throw new Error('X is down');
            }
            const response = await environment.TwitterProxy.fetch(request);
            delivered = (await response.clone().text()).includes(original);
            return response;
          }
        }
      }
    );
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(failures).toBeGreaterThan(0);
    expect(html).toContain('discord:component-embed');
    expect(html).toContain('application/activity+json');
  });
});

test('an article that X sent without its content keeps its other embeds', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const response = await app.request(
    'https://fxtwitter.com/jack/status/20',
    { headers: { 'User-Agent': DISCORD } },
    {
      ...harness,
      TwitterProxy: {
        fetch: async (request: string) => {
          const response = await harness.TwitterProxy.fetch(request);
          return new Response(
            JSON.stringify(await response.json(), (_key, value) =>
              value?.rest_id === '20' && value.legacy
                ? {
                    ...value,
                    article: { article_results: { result: { title: 'Title', content_state: {} } } }
                  }
                : value
            )
          );
        }
      }
    }
  );
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(html).toContain('application/activity+json');
  expect(html).not.toContain('discord:component-embed');
  expect(error).toHaveBeenCalledWith('Checking the length of the post failed', expect.anything());
});

describe('activity embed limits', () => {
  const post = (overrides: Partial<Record<keyof APIStatus, unknown>>): APIStatus =>
    ({ text: '', replying_to: null, ...overrides }) as unknown as APIStatus;
  const exceeds = (
    status: APIStatus,
    translated = false,
    replyParent: Parameters<typeof exceedsActivityEmbed>[2] = 'notLoaded'
  ) => exceedsActivityEmbed(status, () => translated, replyParent);
  const lines = (count: number) => Array(count).fill('a').join('\n');

  test('lines, including the blank one and the engagement counts below the post', () => {
    expect(exceeds(post({ text: lines(18) }))).toBe(false);
    expect(exceeds(post({ text: lines(19) }))).toBe(true);
  });

  test('bytes instead of characters', () => {
    expect(exceeds(post({ text: 'a'.repeat(900) }))).toBe(false);
    expect(exceeds(post({ text: 'a'.repeat(1000) }))).toBe(true);
    expect(exceeds(post({ text: 'あ'.repeat(300) }))).toBe(false);
    expect(exceeds(post({ text: 'あ'.repeat(330) }))).toBe(true);
  });

  test('a translation, a quote and a reply parent take room too', () => {
    const text = 'a'.repeat(600);
    expect(exceeds(post({ text }))).toBe(false);
    expect(exceeds(post({ text }), true)).toBe(true);
    expect(exceeds(post({ text, quote: post({ text }) }))).toBe(true);
    expect(exceeds(post({ text, replying_to: { screen_name: 'a', status: '1' } }))).toBe(true);
  });

  test('a loaded parent and translation count at their real length', () => {
    const reply = post({
      text: 'a'.repeat(400),
      translation: { text: 'a'.repeat(200) },
      replying_to: { screen_name: 'a', status: '1' }
    });
    const parent = (length: number) => post({ text: 'a'.repeat(length) });
    expect(exceeds(reply)).toBe(true);
    expect(exceeds(reply, false, parent(20))).toBe(false);
    /* It's shortened to 300 characters in the embed */
    expect(exceeds(post({ ...reply, translation: undefined }), false, parent(5000))).toBe(false);
    const deleted = { type: 'tombstone', reason: 'deleted', message: '' } as never;
    expect(exceeds(reply, false, deleted)).toBe(false);
    expect(exceeds(reply, false, null)).toBe(false);
  });

  test('a reply translated together with its parent counts like the grouped embed', () => {
    const translated = (text: string, source_lang: string) =>
      post({
        text,
        translation: { text, source_lang },
        author: { name: 'Name', screen_name: 'name' },
        replying_to: { screen_name: 'a', status: '1' }
      });
    const reply = translated(lines(4), 'ja');
    expect(exceeds(reply, false, translated(lines(2), 'ja'))).toBe(false);
    expect(exceeds(reply, false, translated(lines(2), 'ko'))).toBe(true);
    expect(exceeds(translated(lines(8), 'ja'), false, translated(lines(2), 'ja'))).toBe(true);
  });

  test('an unavailable quote takes no room', () => {
    const quote = { type: 'tombstone', reason: 'deleted', message: 'Deleted' };
    expect(exceeds(post({ text: 'a'.repeat(900), quote }))).toBe(false);
  });

  test('an article counts by its content', () => {
    const block = (text: string, entityKey?: number) => ({
      type: entityKey === undefined ? 'unstyled' : 'atomic',
      text,
      data: {},
      inlineStyleRanges: [],
      entityRanges: entityKey === undefined ? [] : [{ key: entityKey, offset: 0, length: 1 }]
    });
    const article = (...blocks: ReturnType<typeof block>[]) =>
      post({
        text: 'link',
        article: {
          title: 'Title',
          content: {
            blocks,
            entityMap: [
              { key: '0', value: { type: 'MARKDOWN', data: { markdown: lines(20) } } },
              { key: '1', value: { type: 'TWEET', data: { tweetId: '20' } } }
            ]
          }
        }
      } as never);
    const paragraphs = (count: number) => Array(count).fill(block('a'));
    const embeddedPosts = Array(20).fill(block(' ', 1));

    expect(exceeds(article(block('a'.repeat(900))))).toBe(false);
    expect(exceeds(article(block('a'.repeat(1000))))).toBe(true);
    /* A blank line separates paragraphs */
    expect(exceeds(article(...paragraphs(9)))).toBe(false);
    expect(exceeds(article(...paragraphs(10)))).toBe(true);
    expect(exceeds(article(block('intro'), block(' ', 0)))).toBe(true);
    /* The activity embed skips embedded posts */
    expect(exceeds(article(block('intro'), ...embeddedPosts))).toBe(false);
  });
});
