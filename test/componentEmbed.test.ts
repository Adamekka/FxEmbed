import { beforeAll, describe, expect, test, vi } from 'vitest';
import type { Context } from 'hono';
import i18next from 'i18next';
import icu from 'i18next-icu';
import { app } from '../src/worker';
import harness from './helpers/harness';
import translationResources from '../i18n/resources';
import {
  buildComponentEmbed,
  ComponentType,
  getShouldUseComponentEmbed,
  keepsClassicPlayerEmbed,
  renderComponentEmbed,
  type ComponentEmbedPayload
} from '../src/embed/components';
import {
  escapeMarkdown,
  formatTextMarkdown,
  formatTextMarkdownWithin,
  truncateBetweenTokens,
  visibleMarkdown
} from '../src/helpers/markdown';
import { bestArticleVideoMp4, renderArticleToMarkdown } from '../src/helpers/article';
import { DataProvider } from '../src/enum';
import type { APIStatus } from '../src/types/apiStatus';

/* Rollout stays at 0%. These tests cover the feature once the experiment is enabled. */
vi.mock('../src/experiments', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/experiments')>();
  return {
    ...actual,
    experimentCheck: (experiment: import('../src/experiments').Experiment, condition = true) =>
      experiment === actual.Experiment.COMPONENT_EMBED
        ? condition
        : actual.experimentCheck(experiment, condition)
  };
});

const discordHeaders = {
  'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
};

const COMPONENT_EMBED_REGEX =
  /<script id="discord:component-embed" type="application\/json">(.*?)<\/script>/s;

type AnyComponent = { type: number; [key: string]: unknown };

const flatten = (components: AnyComponent[]): AnyComponent[] =>
  components.flatMap(component => [
    component,
    ...flatten((component.components as AnyComponent[] | undefined) ?? []),
    ...(component.accessory ? [component.accessory as AnyComponent] : [])
  ]);

const allComponents = (payload: ComponentEmbedPayload): AnyComponent[] =>
  flatten(payload.component.components as unknown as AnyComponent[]);

const textContent = (payload: ComponentEmbedPayload): string[] =>
  allComponents(payload)
    .filter(component => component.type === ComponentType.TextDisplay)
    .map(component => component.content as string);

const galleries = (payload: ComponentEmbedPayload) =>
  allComponents(payload).filter(component => component.type === ComponentType.MediaGallery) as {
    type: number;
    items: { media: { url: string }; description?: string }[];
  }[];

const fetchEmbed = async (url: string, headers: Record<string, string> = discordHeaders) => {
  const result = await app.request(new Request(url, { headers }), undefined, harness);
  const html = await result.text();
  const match = html.match(COMPONENT_EMBED_REGEX);
  return {
    status: result.status,
    html,
    payload: match ? (JSON.parse(match[1]) as ComponentEmbedPayload) : null
  };
};

const context = (url = 'https://fxtwitter.com/x/status/1') =>
  ({
    req: {
      url,
      header: (name: string) => (name.toLowerCase() === 'user-agent' ? 'Discordbot/2.0' : undefined)
    }
  }) as unknown as Context;

const makeStatus = (overrides: Record<string, unknown> = {}): APIStatus =>
  ({
    type: 'status',
    id: '1',
    url: 'https://x.com/someone/status/1',
    text: 'hello world',
    created_at: '2024-01-01T12:00:00.000Z',
    created_timestamp: 1704110400,
    likes: 10,
    reposts: 2,
    replies: 1,
    author: {
      id: '42',
      name: 'Some One',
      screen_name: 'some_one',
      url: 'https://x.com/some_one',
      avatar_url: 'https://pbs.twimg.com/profile_images/1/avatar_200x200.jpg'
    },
    media: {},
    raw_text: { text: 'hello world', facets: [] },
    lang: 'en',
    possibly_sensitive: false,
    replying_to: null,
    source: null,
    embed_card: 'tweet',
    provider: DataProvider.Twitter,
    ...overrides
  }) as unknown as APIStatus;

const photo = (n: number, altText?: string) => ({
  type: 'photo',
  url: `https://pbs.twimg.com/media/photo${n}.jpg?name=orig`,
  width: 1200,
  height: 800,
  ...(altText ? { altText } : {})
});

const build = (
  status: APIStatus,
  flags = {},
  mediaNumber?: number,
  replyParent: Parameters<typeof buildComponentEmbed>[0]['replyParent'] = null
) =>
  buildComponentEmbed({
    context: context(),
    status,
    publicUrl: status.url,
    flags,
    mediaNumber,
    replyParent
  });

/** What Discord counts: the escaped JSON inside the script tag, as UTF-8 */
const payloadBytes = (payload: ComponentEmbedPayload): number =>
  new TextEncoder().encode(renderComponentEmbed(payload).match(COMPONENT_EMBED_REGEX)?.[1]).length;

const block = (
  key: string,
  type: string,
  text: string,
  extra: Partial<{
    inlineStyleRanges: { offset: number; length: number; style: string }[];
    entityRanges: { key: number; offset: number; length: number }[];
    data: Record<string, unknown>;
  }> = {}
) => ({
  key,
  type,
  text,
  data: extra.data ?? {},
  entityRanges: extra.entityRanges ?? [],
  inlineStyleRanges: extra.inlineStyleRanges ?? []
});

const articleMedia = (id: string) => ({
  id,
  media_key: `3_${id}`,
  media_id: id,
  media_info: {
    __typename: 'ApiImage',
    original_img_width: 1600,
    original_img_height: 900,
    original_img_url: `https://pbs.twimg.com/media/${id}.jpg`,
    color_info: { palette: [] }
  }
});

beforeAll(async () => {
  await i18next.use(icu).init({ lng: 'en', resources: translationResources, fallbackLng: 'en' });
});

describe('markdown helpers', () => {
  test('escapes Discord markdown in user text', () => {
    expect(escapeMarkdown('*bold* _it_ ~~s~~ `c` ||sp|| [a](b) <t:1>')).toEqual(
      '\\*bold\\* \\_it\\_ \\~\\~s\\~\\~ \\`c\\` \\|\\|sp\\|\\| \\[a\\](b) \\<t:1\\>'
    );
    expect(escapeMarkdown('# not a heading\n-# not subtext\nmid # fine')).toEqual(
      '\\# not a heading\n\\-# not subtext\nmid # fine'
    );
  });

  test('links mentions and hashtags, leaves URLs bare', () => {
    expect(
      formatTextMarkdown(
        'hi @some_user, see https://example.com/a_b_(c). #tag_1 not@email',
        DataProvider.Twitter
      )
    ).toEqual(
      'hi [@some\\_user](https://x.com/some_user), see https://example.com/a_b_(c). ' +
        '[#tag\\_1](https://x.com/hashtag/tag_1) not@email'
    );
    expect(formatTextMarkdown('@alice.bsky.social.', DataProvider.Bluesky)).toEqual(
      '[@alice.bsky.social](https://bsky.app/profile/alice.bsky.social).'
    );
  });

  test('keeps links when they fit', () => {
    expect(formatTextMarkdownWithin('hi @jack', DataProvider.Twitter, 100)).toEqual({
      markdown: 'hi [@jack](https://x.com/jack)',
      truncated: false
    });
  });

  test('drops mention and hashtag links before cutting any text', () => {
    const text = Array.from({ length: 40 }, (_, i) => `@user${i} #tag${i}`).join(' ');
    const { markdown, truncated } = formatTextMarkdownWithin(text, DataProvider.Twitter, 1000);
    expect(truncated).toBe(false);
    expect(markdown).toEqual(text);
  });

  test('truncation never exceeds the limit', () => {
    const text = Array.from({ length: 200 }, (_, i) => `@user_${i} #tag_${i}`).join(' ');
    const { markdown, truncated } = formatTextMarkdownWithin(text, DataProvider.Twitter, 1000);
    expect(truncated).toBe(true);
    expect(markdown.length).toBeLessThanOrEqual(1000);
    expect(markdown.endsWith('…')).toBe(true);
  });

  test('visible text leaves out link targets and escapes', () => {
    const text = 'hi @some_user [a](b) \\ *not bold* #tag_1\n# no heading';
    expect(visibleMarkdown(formatTextMarkdown(text, DataProvider.Twitter))).toEqual(text);
    expect(
      visibleMarkdown('### **Bold** *it* ~~no~~\n> **[a](https://b.c)** 2 > 1\n-# end')
    ).toEqual('Bold it no\na 2 > 1\nend');
  });

  test.each([
    /* An ellipsis right behind a URL would become part of its link */
    ['https://www.google.com/maps/@50.0755,14.4378,15z', ' …'],
    ['@some-one.bsky.social', '…'],
    ['#hashtag', '…']
  ])('shortening keeps %s whole or drops it', (link, ending) => {
    const text = `see ${link} now`;
    const linkEnd = 'see '.length + link.length;
    const shortest = linkEnd + ending.length;
    for (let length = 'see '.length + 2; length < shortest; length++) {
      expect(truncateBetweenTokens(text, length)).toEqual('see …');
    }
    expect(truncateBetweenTokens(text, shortest)).toEqual(`see ${link}${ending}`);
    expect(truncateBetweenTokens(`see ${link}`, linkEnd)).toEqual(`see ${link}`);
  });

  test.each(['https://example.org/other', '@some_one', '#hashtag'])(
    'dropping %s leaves a space between the URL before it and the ellipsis',
    link => {
      const url = 'https://example.com/news';
      expect(truncateBetweenTokens(`${url} ${link} now`, url.length + 5)).toEqual(`${url} …`);
    }
  );
});

describe('article markdown', () => {
  test('renders headings, styles, links, lists, quotes, and code', () => {
    const { markdown, collectedMedia, wasTruncated } = renderArticleToMarkdown(
      {
        blocks: [
          block('a', 'header-one', 'Big heading'),
          block('b', 'unstyled', 'Some bold and a link here', {
            inlineStyleRanges: [{ offset: 5, length: 5, style: 'Bold' }],
            data: { urls: [{ fromIndex: 16, toIndex: 20, text: 'https://example.com' }] }
          }),
          block('c', 'unordered-list-item', 'first'),
          block('d', 'unordered-list-item', 'second'),
          block('e', 'ordered-list-item', 'one'),
          block('f', 'ordered-list-item', 'two'),
          block('g', 'blockquote', 'quoted *text*'),
          block('h', 'atomic', ' ', { entityRanges: [{ key: 0, offset: 0, length: 1 }] }),
          block('i', 'atomic', ' ', { entityRanges: [{ key: 1, offset: 0, length: 1 }] })
        ],
        entityMap: [
          {
            key: '0',
            value: {
              type: 'MEDIA',
              mutability: 'Immutable',
              data: {
                entityKey: '0',
                mediaItems: [{ localMediaId: '0', mediaCategory: 'image', mediaId: 'm1' }]
              }
            }
          },
          {
            key: '1',
            value: {
              type: 'MARKDOWN',
              mutability: 'Mutable',
              data: { entityKey: '1', markdown: '```ts\nconst a = 1;\n```' }
            }
          }
        ]
      } as unknown as TwitterArticleContentState,
      { maxLength: 4000, mediaEntities: [articleMedia('m1')] as unknown as TwitterApiMedia[] }
    );

    expect(markdown).toEqual(
      [
        '## Big heading',
        'Some **bold** and a [link](https://example.com) here',
        '- first\n- second\n1. one\n2. two',
        '> quoted \\*text\\*',
        '```ts\nconst a = 1;\n```'
      ].join('\n\n')
    );
    expect(collectedMedia.map(media => media.media_id)).toEqual(['m1']);
    expect(wasTruncated).toBe(false);
  });

  test('moves whitespace outside of style markers', () => {
    const { markdown } = renderArticleToMarkdown(
      {
        blocks: [
          block('a', 'unstyled', 'a bold  words b', {
            inlineStyleRanges: [
              { offset: 1, length: 6, style: 'Bold' },
              { offset: 7, length: 7, style: 'Italic' }
            ]
          })
        ],
        entityMap: []
      } as unknown as TwitterArticleContentState,
      { maxLength: 4000, mediaEntities: [] }
    );
    expect(markdown).toEqual('a **bold**  *words* b');
  });

  test('drops a link at the cut instead of shortening its label', () => {
    const intro = 'word '.repeat(60);
    const render = (maxLength: number) =>
      renderArticleToMarkdown(
        {
          blocks: [
            block('a', 'unstyled', `${intro}read this long label here ${intro}`, {
              data: { urls: [{ fromIndex: 305, toIndex: 320, text: 'https://example.com' }] }
            })
          ],
          entityMap: []
        } as unknown as TwitterArticleContentState,
        { maxLength, mediaEntities: [] }
      ).markdown;
    expect(render(315)).toEqual(`${intro}read…`);
    expect(render(400)).toContain('[this long label](https://example.com)');
  });

  test('truncates long articles within the limit', () => {
    const blocks = Array.from({ length: 50 }, (_, i) =>
      block(`b${i}`, 'unstyled', `Paragraph ${i} `.repeat(30))
    );
    const { markdown, wasTruncated } = renderArticleToMarkdown(
      { blocks, entityMap: [] } as unknown as TwitterArticleContentState,
      { maxLength: 2000, mediaEntities: [] }
    );
    expect(wasTruncated).toBe(true);
    expect(markdown.length).toBeLessThanOrEqual(2000);
    expect(markdown.endsWith('…')).toBe(true);
  });

  test('drops mention links from articles that would otherwise be truncated', () => {
    const mentions = (text: string) => ({
      mentions: [...text.matchAll(/@(\w+)/g)].map(match => ({
        fromIndex: match.index,
        toIndex: match.index! + match[0].length,
        text: match[1]
      }))
    });
    const text = Array.from({ length: 40 }, (_, i) => `@user${i}`).join(' ');
    const render = (maxLength: number) =>
      renderArticleToMarkdown(
        {
          blocks: [block('a', 'unstyled', text, { data: mentions(text) })],
          entityMap: []
        } as unknown as TwitterArticleContentState,
        { maxLength, mediaEntities: [] }
      );
    expect(render(4000).markdown).toContain('[@user0](https://x.com/user0)');
    expect(render(500)).toMatchObject({ markdown: text, wasTruncated: false });
  });
});

describe('article video renditions', () => {
  test('the best one is the highest-bitrate MP4 with a link, under either bitrate name', () => {
    const video = {
      variants: [
        { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl/a.m3u8' },
        { bit_rate: 5_000_000, content_type: 'video/mp4' },
        { bit_rate: 300_000, content_type: 'video/mp4', url: 'https://video.twimg.com/low.mp4' },
        { bitrate: 2_000_000, content_type: 'video/mp4', url: 'https://video.twimg.com/high.mp4' }
      ]
    };

    expect(bestArticleVideoMp4(video as never)?.url).toBe('https://video.twimg.com/high.mp4');
  });

  test('nested renditions are compared under either bitrate name', () => {
    const video = {
      video_info: {
        variants: [
          { bitrate: 300_000, content_type: 'video/mp4', url: 'https://video.twimg.com/low.mp4' },
          {
            bit_rate: 2_000_000,
            content_type: 'video/mp4',
            url: 'https://video.twimg.com/high.mp4'
          }
        ]
      }
    };

    expect(bestArticleVideoMp4(video as never)?.url).toBe('https://video.twimg.com/high.mp4');
  });

  test('an empty direct list falls through to the nested renditions', () => {
    const video = {
      variants: [],
      video_info: {
        variants: [
          { bitrate: 832_000, content_type: 'video/mp4', url: 'https://video.twimg.com/a.mp4' }
        ]
      }
    };

    expect(bestArticleVideoMp4(video as never)?.url).toBe('https://video.twimg.com/a.mp4');
  });
});

describe('component embed builder', () => {
  test('basic layout: author, text, media, footer with link button', () => {
    const payload = build(
      makeStatus({ media: { all: [photo(1, 'alt one'), photo(2)], photos: [photo(1), photo(2)] } })
    );
    const [header, body, mediaGallery, separator, footer] = payload.component
      .components as unknown as AnyComponent[];

    expect(payload.component.type).toEqual(ComponentType.Container);
    expect(header).toEqual({
      type: ComponentType.TextDisplay,
      content: '### [Some One](https://x.com/some_one)\n\n-# @some\\_one'
    });
    expect(body).toEqual({ type: ComponentType.TextDisplay, content: 'hello world' });
    expect(mediaGallery).toEqual({
      type: ComponentType.MediaGallery,
      items: [
        { media: { url: photo(1).url }, description: 'alt one' },
        { media: { url: photo(2).url } }
      ]
    });
    expect(separator.type).toEqual(ComponentType.Separator);
    expect(footer.accessory).toEqual({
      type: ComponentType.Button,
      style: 5,
      url: 'https://x.com/someone/status/1',
      label: 'View on X'
    });
    expect((footer.components as AnyComponent[]).map(component => component.content)).toEqual([
      '-# <:Replies:1554338278545825812> 1    <:Reposts:1554354865013260411> 2    <:Likes:1554338262116737044> 10',
      '-# **kirkyx** · <t:1704110400:f>'
    ]);
  });

  test('button says Twitter or X depending on the domain', () => {
    const label = (flags: object) =>
      (
        (build(makeStatus(), flags).component.components.at(-1) as unknown as AnyComponent)
          .accessory as AnyComponent
      ).label;
    expect(label({ isXDomain: false })).toEqual('View on Twitter');
    expect(label({ isXDomain: true })).toEqual('View on X');
  });

  test.each([
    ['English', 'word '.repeat(3000)],
    ['Japanese', '日本語の長い投稿です。'.repeat(500)],
    ['escaped characters', 'some_words & "quotes" '.repeat(500)]
  ])('fills the payload without exceeding its size for a very long post in %s', (_, text) => {
    const payload = build(makeStatus({ text }));
    expect(payloadBytes(payload)).toBeLessThanOrEqual(3000);
    expect(payloadBytes(payload)).toBeGreaterThan(2900);
    expect(textContent(payload).some(content => content.endsWith('…'))).toBe(true);
  });

  test('shows a long post whole and gives the quote the rest', () => {
    const text = 'Main post line.\n\n'.repeat(80).trim();
    const quote = makeStatus({ id: '2', text: 'quoted '.repeat(500) });
    const payload = build(makeStatus({ text, quote }));
    const texts = textContent(payload);
    expect(texts).toContain(text);
    expect(texts.find(content => content.startsWith('> '))?.length).toBeGreaterThan(700);
    expect(payloadBytes(payload)).toBeLessThanOrEqual(3000);
  });

  test('cuts the quote before the post', () => {
    const quote = makeStatus({ id: '2', text: 'quoted '.repeat(500) });
    const payload = build(makeStatus({ text: 'word '.repeat(3000), quote }));
    const texts = textContent(payload);
    expect(texts[1].length).toBeGreaterThan(1800);
    expect(texts[2]).toMatch(/quoted.*…$/s);
    expect(payloadBytes(payload)).toBeLessThanOrEqual(3000);
  });

  test('leaves out alt text only when the post needs the room', () => {
    const media = { all: [photo(1, 'described '.repeat(100))] };
    const described = (text: string) =>
      galleries(build(makeStatus({ text, media })))[0].items[0].description;
    expect(described('short')).toMatch(/^described/);
    expect(described('word '.repeat(450))).toBeUndefined();
  });

  test('a link at the cut is dropped instead of pointing somewhere else', () => {
    const url = `https://example.com/${'a'.repeat(3000)}`;
    const body = textContent(build(makeStatus({ text: `${'word '.repeat(300)}${url}` })))[1];
    expect(body).toMatch(/word …$/);
  });

  test('refuses to build an embed that shows less than the activity embed', () => {
    const media = (count: number) => ({
      all: Array.from({ length: count }, (_, i) => ({
        ...photo(i),
        url: `https://cdn.example/${i}?signature=${'s'.repeat(300)}`
      }))
    });
    const text = 'word '.repeat(500);
    expect(() => build(makeStatus({ media: media(10) }))).toThrow(/too little room/);
    expect(() => build(makeStatus({ text, media: media(5) }))).toThrow(/too little room/);
    expect(() => build(makeStatus({ text, media: media(3) }))).not.toThrow();

    const link = `https://example.com/${'a'.repeat(3000)}`;
    expect(() => build(makeStatus({ text: `Intro ${link} ${text}` }))).toThrow(/too little room/);
    /* Every `_` takes three bytes in the payload but shows as one */
    expect(() => build(makeStatus({ text: '_'.repeat(3000) }))).toThrow(/too little room/);
  });

  test('refuses to leave out media whose URL is too long', () => {
    const media = (length: number) => ({
      all: [{ ...photo(1), url: 'https://cdn.example/'.padEnd(length, 'v') }]
    });
    expect(galleries(build(makeStatus({ media: media(2048) })))).toHaveLength(1);
    expect(() => build(makeStatus({ media: media(2049) }))).toThrow(/Media URL is too long/);
  });

  test('a quote counts towards the text a crowded post has to show', () => {
    const japanese = '日本語の長い投稿です。'.repeat(100);
    const payload = build(
      makeStatus({
        text: japanese,
        quote: makeStatus({ id: '2', text: japanese }),
        media: {
          all: [photo(1), photo(2)].map(item => ({
            ...item,
            url: `${item.url}?${'s'.repeat(400)}`
          }))
        }
      })
    );
    /* Fewer characters than would reach the activity embed's 1,000 bytes without the quote */
    expect(textContent(payload)[1].length).toBeLessThan(334);
    expect(payloadBytes(payload)).toBeLessThanOrEqual(3000);
  });

  test('leaves out alt text that would push a quote below what the activity embed shows', () => {
    const payload = build(
      makeStatus({
        text: 'So true!',
        media: { all: [photo(1, '写真の詳しい説明。'.repeat(70))] },
        quote: makeStatus({ id: '2', text: 'quoted '.repeat(250) })
      })
    );
    expect(galleries(payload)[0].items[0].description).toBeUndefined();
    expect(textContent(payload).find(content => content.startsWith('> '))).toContain(
      'quoted '.repeat(240)
    );
  });

  test('keeps alt text that fits beside a long post, before growing the quote', () => {
    const payload = build(
      makeStatus({
        text: 'word '.repeat(300),
        media: { all: [photo(1, 'described '.repeat(40))] },
        quote: makeStatus({ id: '2', text: 'quoted '.repeat(500) })
      })
    );
    expect(galleries(payload)[0].items[0].description).toMatch(/^described/);
    expect(textContent(payload)).toContain('word '.repeat(300));
    expect(payloadBytes(payload)).toBeGreaterThan(2900);
  });

  test('shows the post a reply answers in place of its author link', () => {
    const reply = makeStatus({
      replying_to: { screen_name: 'other', status: '0', url: 'https://x.com/other/status/0' }
    });
    const parent = makeStatus({
      id: '0',
      url: 'https://x.com/other/status/0',
      text: 'parent '.repeat(200),
      author: { name: 'Other', screen_name: 'other', url: 'https://x.com/other' }
    });
    const texts = textContent(build(reply, {}, undefined, parent));
    expect(texts[0]).not.toContain('Replying to');
    expect(texts[1]).toMatch(
      /^> \*\*↩ \[Other \(@other\)\]\(https:\/\/x\.com\/other\/status\/0\)\*\*\n> parent/
    );
    expect(texts[1].length).toBeLessThan(400);
    expect(texts[2]).toEqual('hello world');

    /* The parent's limit applies to its text, not to the links and escapes added to it */
    const link = 'https://example.com/some_page';
    const full = `@some_one ${'word '.repeat(60)}`.slice(0, 299 - link.length) + ` ${link}`;
    expect(full).toHaveLength(300);
    expect(textContent(build(reply, {}, undefined, { ...parent, text: full }))[1]).toMatch(
      new RegExp(`\\[@some\\\\_one\\]\\(https://x\\.com/some_one\\).*${link}$`)
    );

    const deleted = { type: 'tombstone', reason: 'deleted', message: '' } as never;
    expect(textContent(build(reply, {}, undefined, deleted))[1]).toMatch(
      /^> \*\*↩ \[Replying to @other\]\(.*\)\*\*\n> \*.+\*$/
    );
  });

  test('a reply translated together with the post it answers shows both originals below', () => {
    const translation = (text: string, source_lang: string) => ({
      text,
      source_lang,
      source_lang_en: '',
      target_lang: 'en'
    });
    const reply = makeStatus({
      text: 'Respuesta *original*',
      translation: translation('Translated reply', 'es'),
      replying_to: { screen_name: 'other', status: '0', url: 'https://x.com/other/status/0' }
    });
    const parent = (source_lang: string) =>
      makeStatus({
        id: '0',
        url: 'https://x.com/other/status/0',
        text: 'Pregunta original',
        translation: translation('Translated question', source_lang),
        author: { name: 'Other', screen_name: 'other', url: 'https://x.com/other' }
      });
    expect(textContent(build(reply, {}, undefined, parent('es-MX'))).slice(1, 3)).toEqual([
      '> **↩ [Other (@other)](https://x.com/other/status/0)**\n> Translated question',
      'Translated reply\n\n> **Spanish originals**\n' +
        '> **Other** Pregunta original\n> **Some One** Respuesta \\*original\\*'
    ]);
    /* The parent's original makes room for the reply's own */
    const long = makeStatus({
      ...reply,
      text: '返信の原文です。'.repeat(56),
      translation: translation('word '.repeat(180), 'ja')
    });
    const longParent = {
      ...parent('ja'),
      text: '質問の原文です。'.repeat(37),
      translation: translation('question '.repeat(30), 'ja')
    };
    const payload = build(long, {}, undefined, longParent as APIStatus);
    const [, parentTranslation, body] = textContent(payload);
    expect(parentTranslation).toContain('question '.repeat(30).trim());
    expect(body).toContain('word '.repeat(180).trim());
    expect(body).toContain('**Japanese originals**');
    expect(body).toMatch(/\*\*Other\*\* 質問.*…\n> \*\*Some One\*\* 返信/);
    expect(payloadBytes(payload)).toBeLessThanOrEqual(3000);

    /* Without room for the originals, each translation keeps its label */
    const longer = { ...long, translation: translation('word '.repeat(600), 'ja') } as APIStatus;
    const labeled = textContent(build(longer, {}, undefined, longParent as APIStatus));
    expect(labeled[1]).toContain('Translated from Japanese');
    expect(labeled[2]).toContain('Translated from Japanese');

    /* Another language needs its own heading */
    const separate = textContent(build(reply, {}, undefined, parent('pt')));
    expect(separate[1]).toContain('Pregunta original');
    expect(separate[2]).toContain('Translated from Spanish');
  });

  test('author avatar is the header accessory when the post has no media', () => {
    const header = build(makeStatus()).component.components[0] as unknown as AnyComponent;
    expect(header.type).toEqual(ComponentType.Section);
    expect(header.accessory).toEqual({
      type: ComponentType.Thumbnail,
      media: { url: 'https://pbs.twimg.com/profile_images/1/avatar_200x200.jpg' }
    });
    expect((header.components as AnyComponent[])[0].content).toEqual(
      '### [Some One](https://x.com/some_one)\n\n-# @some\\_one'
    );
  });

  test('text-only flag drops media and shows the avatar instead', () => {
    const payload = build(makeStatus({ media: { all: [photo(1)] } }), { textOnly: true });
    expect(galleries(payload)).toHaveLength(0);
    expect((payload.component.components[0] as unknown as AnyComponent).type).toEqual(
      ComponentType.Section
    );
  });

  test('media number selects a single item', () => {
    const payload = build(makeStatus({ media: { all: [photo(1), photo(2), photo(3)] } }), {}, 2);
    expect(galleries(payload)[0].items).toEqual([{ media: { url: photo(2).url } }]);
  });

  test('force mosaic uses the mosaic image', () => {
    const payload = build(
      makeStatus({
        media: {
          all: [photo(1), photo(2)],
          mosaic: {
            type: 'mosaic_photo',
            formats: { jpeg: 'https://mosaic.example/1.jpg', webp: 'https://mosaic.example/1.webp' }
          }
        }
      }),
      { forceMosaic: true }
    );
    expect(galleries(payload)[0].items).toEqual([
      { media: { url: 'https://mosaic.example/1.jpg' } }
    ]);
  });

  test('caps galleries at 10 items', () => {
    const all = Array.from({ length: 12 }, (_, i) => photo(i));
    expect(galleries(build(makeStatus({ media: { all } })))[0].items).toHaveLength(10);
  });

  test('shows translation with the original quoted below', () => {
    const payload = build(
      makeStatus({
        text: 'hola mundo',
        translation: { text: 'hello world', source_lang: 'es', target_lang: 'en' }
      })
    );
    expect(textContent(payload)[1]).toEqual(
      '-# 📑 Translated from Spanish\nhello world\n\n> **Original text**\n> hola mundo'
    );
  });

  test('reply and quote with media fallback', () => {
    const payload = build(
      makeStatus({
        replying_to: {
          screen_name: 'other',
          status: '0',
          url: 'https://x.com/other/status/0'
        },
        quote: makeStatus({
          id: '2',
          url: 'https://x.com/quoted/status/2',
          text: 'quoted text',
          author: { name: 'Quoted', screen_name: 'quoted', url: '', avatar_url: null },
          media: { all: [photo(9)] }
        })
      })
    );
    const texts = textContent(payload);
    expect(texts[0]).toContain('-# ↩ [Replying to @other](https://x.com/other/status/0)');
    expect(texts).toContain(
      '> **[Quoting Quoted (@quoted)](https://x.com/quoted/status/2)**\n> quoted text'
    );
    expect(galleries(payload)[0].items).toEqual([{ media: { url: photo(9).url } }]);
  });

  test('refuses to leave out an article video that has no MP4', () => {
    const video = {
      ...articleMedia('video'),
      media_info: {
        __typename: 'ApiVideo',
        variants: [
          { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl/a.m3u8' }
        ]
      }
    };
    const article = { title: 'Title', media_entities: [], content: { blocks: [], entityMap: [] } };
    expect(() => build(makeStatus({ article: { ...article, cover_media: video } }))).toThrow(
      /no MP4/
    );
  });

  test('an article cover counts towards the ten items Discord allows in all galleries', () => {
    const cover = articleMedia('cover');
    const inline = Array.from({ length: 12 }, (_, i) => articleMedia(`inline${i}`));
    const payload = build(
      makeStatus({
        article: {
          title: 'Title',
          cover_media: cover,
          media_entities: inline,
          content: {
            blocks: inline.map((_, i) =>
              block(`b${i}`, 'atomic', ' ', { entityRanges: [{ key: i, offset: 0, length: 1 }] })
            ),
            entityMap: inline.map((media, i) => ({
              key: String(i),
              value: { type: 'MEDIA', data: { mediaItems: [{ mediaId: media.media_id }] } }
            }))
          }
        }
      })
    );
    expect(galleries(payload).map(({ items }) => items.length)).toEqual([1, 9]);
  });

  test('an article without a cover still embeds', () => {
    const payload = build(
      makeStatus({
        article: {
          title: 'Title',
          cover_media: {},
          media_entities: [],
          content: { blocks: [block('a', 'unstyled', 'Intro paragraph')], entityMap: [] }
        }
      })
    );
    expect(textContent(payload)).toContain('Intro paragraph');
    expect(galleries(payload)).toEqual([]);
  });

  test('articles get a title, cover image, and markdown body', () => {
    const cover = articleMedia('cover');
    const payload = build(
      makeStatus({
        text: 'https://x.com/i/article/123',
        article: {
          id: '123',
          created_at: '2024-01-01T00:00:00.000Z',
          title: 'My *Article*',
          preview_text: 'preview',
          cover_media: cover,
          media_entities: [cover, articleMedia('inline')],
          content: {
            blocks: [
              block('a', 'unstyled', 'Intro paragraph'),
              block('b', 'atomic', ' ', { entityRanges: [{ key: 0, offset: 0, length: 1 }] })
            ],
            entityMap: [
              {
                key: '0',
                value: {
                  type: 'MEDIA',
                  mutability: 'Immutable',
                  data: {
                    entityKey: '0',
                    mediaItems: [{ localMediaId: '0', mediaCategory: 'image', mediaId: 'inline' }]
                  }
                }
              }
            ]
          }
        }
      })
    );
    const components = payload.component.components as unknown as AnyComponent[];
    expect(components[0].type).toEqual(ComponentType.TextDisplay);
    expect(components[1]).toEqual({
      type: ComponentType.TextDisplay,
      content: '## My \\*Article\\*'
    });
    expect(components[2]).toEqual({
      type: ComponentType.MediaGallery,
      items: [{ media: { url: 'https://pbs.twimg.com/media/cover.jpg' } }]
    });
    expect(components[3]).toEqual({ type: ComponentType.TextDisplay, content: 'Intro paragraph' });
    expect(components[4]).toEqual({
      type: ComponentType.MediaGallery,
      items: [{ media: { url: 'https://pbs.twimg.com/media/inline.jpg' } }]
    });
  });

  test('script tag cannot be closed by post content', () => {
    const tag = renderComponentEmbed(build(makeStatus({ text: '</script><script>alert(1)' })));
    const inner = tag.match(COMPONENT_EMBED_REGEX)?.[1] ?? '';
    expect(inner).not.toContain('<');
    expect(inner).not.toContain('>');
    expect(textContent(JSON.parse(inner))[1]).toEqual('\\</script\\>\\<script\\>alert(1)');
  });
});

describe('component embed eligibility', () => {
  test('only Discord gets component embeds, and embed-shaping flags opt out', () => {
    expect(getShouldUseComponentEmbed(discordHeaders['User-Agent'], {})).toEqual(true);
    expect(getShouldUseComponentEmbed('TelegramBot (like TwitterBot)', {})).toEqual(false);
    for (const flag of ['direct', 'gallery', 'api', 'noActivity', 'archive']) {
      expect(getShouldUseComponentEmbed(discordHeaders['User-Agent'], { [flag]: true })).toEqual(
        false
      );
    }
  });

  test('external-player-only posts keep the player embed', () => {
    const status = makeStatus({
      media: { external: { type: 'video', url: 'https://www.youtube.com/embed/x' } }
    });
    expect(keepsClassicPlayerEmbed(status)).toBe(true);
    expect(
      keepsClassicPlayerEmbed(makeStatus({ media: { all: [photo(1)], photos: [photo(1)] } }))
    ).toBe(false);
  });
});

describe('component embed responses', () => {
  test('Discord gets a component embed alongside the Open Graph fallback', async () => {
    const { status, html, payload } = await fetchEmbed('https://fxtwitter.com/jack/status/20');
    expect(status).toEqual(200);
    expect(payload?.component.type).toEqual(ComponentType.Container);
    expect(textContent(payload!)).toContain('just setting up my twttr');
    expect(JSON.stringify(payload)).toContain('"label":"View on Twitter"');

    const fixupx = await fetchEmbed('https://fixupx.com/jack/status/20');
    expect(JSON.stringify(fixupx.payload)).toContain('"label":"View on X"');
    expect(html).toMatch(/<meta property="og:title"/);
    expect(html).toMatch(/<meta property="og:description"/);
    expect(html).not.toMatch(/application\/activity\+json/);
  });

  test('media posts include a media gallery', async () => {
    const { payload } = await fetchEmbed('https://fxtwitter.com/x/status/1841206275088290279');
    expect(galleries(payload!)).toHaveLength(1);
  });

  test('polls are rendered', async () => {
    const { payload } = await fetchEmbed('https://fxtwitter.com/x/status/1899954694652309701');
    expect(textContent(payload!).some(content => content.includes('**Origin 600i** · 40.9%'))).toBe(
      true
    );
  });

  test('text-only domain has no media gallery', async () => {
    const { payload } = await fetchEmbed('https://t.fxtwitter.com/x/status/1841206275088290279');
    expect(payload).not.toBeNull();
    expect(galleries(payload!)).toHaveLength(0);
  });

  test('old embed and gallery domains keep their classic embeds', async () => {
    const old = await fetchEmbed('https://o.fxtwitter.com/jack/status/20');
    expect(old.status).toEqual(200);
    expect(old.payload).toBeNull();

    const gallery = await fetchEmbed('https://g.fxtwitter.com/x/status/1841206275088290279');
    expect(gallery.status).toEqual(200);
    expect(gallery.payload).toBeNull();
  });

  test('non-Discord clients do not get a component embed', async () => {
    const { payload } = await fetchEmbed('https://fxtwitter.com/jack/status/20', {
      'User-Agent': 'TelegramBot (like TwitterBot)'
    });
    expect(payload).toBeNull();
  });
});
