import { test, expect, vi } from 'vitest';
import { app } from '../src/worker';
import { botHeaders } from './helpers/data';
import harness from './helpers/harness';
import { decodeSnowcode, encodeSnowcode } from '../src/helpers/snowcode';

/* These tests cover the activity embed, which component embeds replace (see componentEmbed.test.ts) */
vi.mock('../src/experiments', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/experiments')>();
  return {
    ...actual,
    experimentCheck: (experiment: import('../src/experiments').Experiment, condition = true) =>
      experiment !== actual.Experiment.COMPONENT_EMBED &&
      actual.experimentCheck(experiment, condition)
  };
});

test('Status response robot', async () => {
  const result = await app.request(
    new Request('https://fxtwitter.com/jack/status/20', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
});

test('Status response robot (trailing slash/query string and extra characters)', async () => {
  const result = await app.request(
    new Request('https://fxtwitter.com/jack/status/20||/?asdf=ghjk&klop;', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
});

test('Status response robot (Discord spoiler on translated URL)', async () => {
  const result = await app.request(
    new Request('https://fxtwitter.com/jack/status/20/en||', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const text = await result.text();
  expect(text).not.toMatch(/Owie, you crashed/);
  expect(text).toMatch(/application\/activity\+json/);
});

test('Status response robot (percent-encoded Discord spoiler on translated URL)', async () => {
  const result = await app.request(
    new Request('https://fxtwitter.com/jack/status/20/en%7C%7C', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const text = await result.text();
  expect(text).not.toMatch(/Owie, you crashed/);
  expect(text).toMatch(/application\/activity\+json/);
});

test('Status response robot (Discord spoiler keeps translation language in activity snowcode)', async () => {
  const result = await app.request(
    new Request('https://fxtwitter.com/jack/status/20/zh-tw||', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const text = await result.text();
  expect(text).not.toMatch(/Owie, you crashed/);
  const match = text.match(/\/statuses\/(\d+)/);
  expect(match?.[1]).toBeTruthy();
  const decoded = decodeSnowcode(match?.[1] ?? '');
  expect(decoded.i).toEqual('20');
  expect(decoded.l).toEqual('zh-tw');
});

const activitySnowcode = async (url: string) => {
  const result = await app.request(
    new Request(url, { method: 'GET', headers: botHeaders }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const match = (await result.text()).match(/\/statuses\/(\d+)/);
  expect(match?.[1]).toBeTruthy();
  return decodeSnowcode(match?.[1] ?? '');
};

test('Status response robot (non-English post translates to English in activity embed)', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/21');
  expect(decoded.i).toEqual('21');
  expect(decoded.l).toEqual('en');
});

test('Status response robot (English post skips automatic translation)', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/20');
  expect(decoded.i).toEqual('20');
  expect(decoded.l).toBeUndefined();
});

test('Status response robot (English reply passes the target on for its parent)', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/991800');
  expect(decoded.i).toEqual('991800');
  expect(decoded.l).toEqual('en');
  expect(decoded.a).toEqual(1);
});

test('Status response robot (language in link overrides automatic translation)', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/21/ja');
  expect(decoded.i).toEqual('21');
  expect(decoded.l).toBeUndefined();
});

test('Status response robot (/original keeps a non-English post untranslated)', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/21/original');
  expect(decoded.i).toEqual('21');
  expect(decoded.l).toBeUndefined();
  expect(decoded.a).toBeUndefined();
});

test('Status response robot (automatic translation is marked in activity snowcode)', async () => {
  const automatic = await activitySnowcode('https://fxtwitter.com/jack/status/21');
  expect(automatic.a).toEqual(1);
  const explicit = await activitySnowcode('https://fxtwitter.com/jack/status/21/de');
  expect(explicit.l).toEqual('de');
  expect(explicit.a).toBeUndefined();
});

test('Activity embed renders the automatic translation with the original', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/21');
  const { encodeSnowcode } = await import('../src/helpers/snowcode');
  const result = await app.request(
    new Request(`https://fxtwitter.com/api/v1/statuses/${encodeSnowcode(decoded)}`, {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const { content } = (await result.json()) as { content: string };
  expect(content).toMatch(/Translated from Japanese/);
  expect(content).toMatch(/Just started using Twitter/);
  expect(content).toMatch(/Original text/);
  expect(content).toMatch(/ツイッターを始めたばかり/);
});

const embedHtml = async (url: string, userAgent: string) => {
  const result = await app.request(
    new Request(url, { method: 'GET', headers: { 'User-Agent': userAgent } }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  return result.text();
};

test('Classic embed shows the automatic translation and the original', async () => {
  const html = await embedHtml('https://o.fxtwitter.com/jack/status/21', 'Discordbot/2.0');
  const description = html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? '';
  expect(description).toMatch(/Translated from Japanese/);
  expect(description).toMatch(/Just started using Twitter/);
  expect(description).toMatch(/Original text/);
  expect(description).toMatch(/ツイッターを始めたばかり/);
});

test('Classic embed leaves the post untranslated with /original', async () => {
  const html = await embedHtml('https://o.fxtwitter.com/jack/status/21/original', 'Discordbot/2.0');
  expect(html).not.toMatch(/Just started using Twitter/);
  expect(html).toMatch(/ツイッターを始めたばかり/);
});

test('JSON API does not translate automatically', async () => {
  const result = await app.request(
    new Request('https://api.fxtwitter.com/jack/status/21', { method: 'GET', headers: botHeaders }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const body = (await result.json()) as { tweet: { translation?: unknown; text: string } };
  expect(body.tweet.text).toEqual('ツイッターを始めたばかり');
  expect(body.tweet.translation).toBeUndefined();
});

const ogDescription = (html: string) =>
  html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? '';

test('Discord player fallback still carries the automatic translation', async () => {
  const html = await embedHtml('https://fxtwitter.com/jack/status/22', 'Discordbot/2.0');
  expect(html).not.toMatch(/application\/activity\+json/);
  const description = ogDescription(html);
  expect(description).toMatch(/Translated from Japanese/);
  expect(description).toMatch(/Just started using Twitter/);
  expect(description).toMatch(/ツイッターを始めたばかり/);
});

test('X link suffixes that are not languages keep the automatic translation', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/21/quotes');
  expect(decoded.l).toEqual('en');
  expect(decoded.a).toEqual(1);
});

test('A non-English quote of an English post is translated in the activity embed', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/23');
  expect(decoded.l).toEqual('en');
  expect(decoded.a).toEqual(1);
  const { encodeSnowcode } = await import('../src/helpers/snowcode');
  const result = await app.request(
    new Request(`https://fxtwitter.com/api/v1/statuses/${encodeSnowcode(decoded)}`, {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  const { content } = (await result.json()) as { content: string };
  expect(content).toMatch(/just setting up my twttr/);
  expect(content).toMatch(/Translated from Japanese/);
  expect(content).toMatch(/Just started using Twitter/);
  expect(content).toMatch(/ツイッターを始めたばかり/);
});

test('A non-English parent of an English reply is translated in the activity embed', async () => {
  const decoded = await activitySnowcode('https://fxtwitter.com/jack/status/991804');
  const { encodeSnowcode } = await import('../src/helpers/snowcode');
  const result = await app.request(
    new Request(`https://fxtwitter.com/api/v1/statuses/${encodeSnowcode(decoded)}`, {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  const { content } = (await result.json()) as { content: string };
  const parent = content.match(/^<blockquote>.*?<\/blockquote>/)?.[0] ?? '';
  expect(parent).toMatch(/Translated from Japanese/);
  expect(parent).toMatch(/Just started using Twitter/);
  expect(parent).toMatch(/ツイッターを始めたばかり/);
  expect(content).toMatch(/the first post in Japanese/);
});

test('A non-English quote keeps its original in the classic embed', async () => {
  const description = ogDescription(
    await embedHtml('https://o.fxtwitter.com/jack/status/23', 'Discordbot/2.0')
  );
  expect(description).toMatch(/Just started using Twitter/);
  expect(description).toMatch(/Original text/);
  expect(description).toMatch(/ツイッターを始めたばかり/);
});

const twitterProxyWithoutGrok = {
  fetch: async (request: string) =>
    new URL(request).pathname.endsWith('/2/grok/translation.json')
      ? new Response('{}')
      : harness.TwitterProxy.fetch(request)
};

test('the main activity translation renders paragraph breaks and escapes markup', async () => {
  const response = await app.request(
    'https://fxtwitter.com/api/v1/statuses/' + encodeSnowcode({ i: '21', l: 'en', a: 1 }),
    { headers: botHeaders },
    {
      TwitterProxy: twitterProxyWithoutGrok,
      AI: {
        run: async () => ({ choices: [{ message: { content: 'First.\n\n<Second>.' } }] })
      }
    }
  );
  const { content } = (await response.json()) as { content: string };
  expect(content).toContain('First.<br>︀︀<br>︀︀&lt;Second&gt;.');
  expect(content).toContain('ツイッターを始めたばかり');
});

test('a loaded reply parent keeps its original when its translation times out', async () => {
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const stalled = Promise.withResolvers<never>();
  const run = vi.fn(() => stalled.promise);
  try {
    const response = await app.request(
      'https://fxtwitter.com/api/v1/statuses/' + encodeSnowcode({ i: '991804', l: 'en', a: 1 }),
      { headers: botHeaders },
      {
        AI: { run },
        TwitterProxy: {
          fetch: async (url: string) => {
            const result = await twitterProxyWithoutGrok.fetch(url);
            const variables = new URL(url).searchParams.get('variables');
            // Leave just enough time to load the Japanese parent and start translating.
            if (variables && JSON.parse(variables).tweetId === '991804') now += 8200;
            return result;
          }
        }
      }
    );
    const { content } = (await response.json()) as { content: string };
    expect(run).toHaveBeenCalledOnce();
    expect(content).toMatch(/^<blockquote>.*ツイッターを始めたばかり.*<\/blockquote>/);
    expect(content).toContain('the first post in Japanese');
  } finally {
    clock.mockRestore();
    stalled.reject(new Error('late translation failure'));
  }
});

test.each(['Discordbot/2.0', 'Mozilla/5.0 Gecko/20100101 Firefox/92.0'])(
  'a quote and the main post share the time spent on Polyglot and Workers AI with %s',
  async userAgent => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const polyglot = vi.fn(async () => {
      now += 4500;
      return Response.json({});
    });
    vi.stubGlobal('fetch', polyglot);
    const run = vi.fn(async () => {
      now += 3750;
      return { choices: [{ message: { content: 'Übersetztes Zitat' } }] };
    });
    try {
      /* The Japanese quote uses up the time left after Polyglot. The English post still
       embeds without starting a second round of translation requests. */
      const response = await app.request(
        'https://o.fxtwitter.com/jack/status/23/de',
        { headers: { 'User-Agent': userAgent } },
        { AI: { run }, TwitterProxy: twitterProxyWithoutGrok }
      );
      const description = ogDescription(await response.text());
      expect(description).toContain('Übersetztes Zitat');
      expect(description).toContain('just setting up my twttr');
      expect(polyglot).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  }
);

test('Workers AI translates automatically and for a requested language', async () => {
  const run = vi.fn(async () => ({
    // Workers AI answers Gemma requests with an OpenAI-style chat completion
    choices: [{ message: { role: 'assistant', content: 'Gerade erst mit Twitter angefangen' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  }));
  /* Grok has nothing, so Workers AI is the only translator left */
  const env = {
    ...harness,
    AI: { run },
    TwitterProxy: twitterProxyWithoutGrok
  };
  const request = (url: string) =>
    app.request(
      new Request(url, { method: 'GET', headers: { 'User-Agent': 'Discordbot/2.0' } }),
      undefined,
      env
    );

  const automatic = await (await request('https://o.fxtwitter.com/jack/status/21')).text();
  expect(run).toHaveBeenCalledOnce();
  expect(ogDescription(automatic)).toMatch(/Translated from Japanese/);
  expect(run.mock.calls[0]).toEqual([
    '@cf/google/gemma-4-26b-a4b-it',
    expect.objectContaining({ chat_template_kwargs: { enable_thinking: false } })
  ]);
  const prompt = JSON.stringify(run.mock.calls[0]);
  expect(prompt).toMatch(/source language is [^.]*\bja\b/);
  expect(prompt).toMatch(/target language is [^.]*\ben\b/);

  await request('https://o.fxtwitter.com/jack/status/21/original');
  expect(run).toHaveBeenCalledOnce();

  const html = await (await request('https://o.fxtwitter.com/jack/status/21/de')).text();
  expect(run).toHaveBeenCalledTimes(2);
  expect(ogDescription(html)).toMatch(/Gerade erst mit Twitter angefangen/);
});
