import { afterEach, expect, test, vi } from 'vitest';
import { Context } from 'hono';
import { translateStatusAI } from '../src/helpers/translateAI';
import { limitDiscordPreview } from '../src/helpers/previewDeadline';

const status = { text: 'ツイッターを始めたばかり', lang: 'ja' } as APIStatus;
const contextWith = (run: (...args: unknown[]) => unknown, host = 'fxtwitter.com') =>
  new Context(
    new Request(`https://${host}/jack/status/21`, { headers: { 'User-Agent': 'Discordbot/2.0' } }),
    { env: { AI: { run } } }
  );

afterEach(() => {
  vi.useRealTimers();
});

test('a long Chinese post translates in parallel and keeps every paragraph in order', async () => {
  vi.useFakeTimers();
  const paragraphs = Array.from(
    { length: 8 },
    (_, i) => `第${i + 1}段${'今天是个好日子。'.repeat(21)}`
  );
  const post = { ...status, text: paragraphs.join('\n\n'), lang: 'zh' };
  const run = vi.fn(async (_model: unknown, input: unknown) => {
    const text = (input as { messages: { content: string }[] }).messages[1].content;
    const index = paragraphs.indexOf(text);
    // The full post takes over 20s. Later sections finish first when requested together.
    await new Promise(resolve => setTimeout(resolve, index < 0 ? 23000 : 6000 - index * 400));
    return { choices: [{ message: { content: `Paragraph ${index + 1}` } }] };
  });

  const embed = contextWith(run);
  await limitDiscordPreview(embed, () => Promise.resolve());
  const translation = translateStatusAI(post, 'en', embed);
  await vi.advanceTimersByTimeAsync(6000);

  expect(run).toHaveBeenCalledTimes(paragraphs.length);
  expect((await translation)?.translated_text).toBe(
    paragraphs.map((_, i) => `Paragraph ${i + 1}`).join('\n\n')
  );
});

test('only the missing sentence group uses the second model', async () => {
  const first = '今天是个好日子。'.repeat(29);
  const second = '明天会更好。'.repeat(10);
  const run = vi
    .fn()
    .mockResolvedValueOnce({ choices: [{ message: { content: 'Today is a good day.' } }] })
    .mockResolvedValueOnce({ choices: [] })
    .mockResolvedValueOnce({ translated_text: 'Tomorrow will be better.' });

  const translation = await translateStatusAI(
    { ...status, text: first + second, lang: 'zh' },
    'en',
    contextWith(run)
  );

  expect(run).toHaveBeenCalledTimes(3);
  expect(run).toHaveBeenLastCalledWith('@cf/meta/m2m100-1.2b', {
    text: second,
    source_lang: 'zh',
    target_lang: 'en'
  });
  expect(translation?.translated_text).toBe('Today is a good day. Tomorrow will be better.');
});

test.each([
  [
    'all paragraphs and indentation',
    Array.from({ length: 24 }, (_, i) => `${i} ${'こんにちは。'.repeat(24)}`).join('\n\n　　'),
    8
  ],
  [
    'a link query at a possible sentence boundary',
    'a'.repeat(663) + ' https://www.youtube.com/watch?v=abc123. ' + 'B'.repeat(100),
    2
  ]
] as const)('a long post preserves %s', async (_label, text, count) => {
  const run = vi.fn(async (_model: unknown, input: unknown) => ({
    choices: [
      { message: { content: (input as { messages: { content: string }[] }).messages[1].content } }
    ]
  }));
  const translation = await translateStatusAI({ ...status, text }, 'en', contextWith(run));

  expect(run).toHaveBeenCalledTimes(count);
  expect(translation?.translated_text).toBe(text);
});

test('Discord shares one X embed deadline across posts, separate from API requests', async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 4000));
    return { choices: [{ message: { content: 'Just started using Twitter' } }] };
  });
  const embed = contextWith(run);
  const api = contextWith(run, 'api.fxtwitter.com');
  await limitDiscordPreview(embed, () => Promise.resolve());
  await vi.advanceTimersByTimeAsync(1000);
  const first = [embed, api].map(c => translateStatusAI(status, 'en', c));
  await vi.advanceTimersByTimeAsync(4000);
  expect((await Promise.all(first)).every(Boolean)).toBe(true);

  const second = [embed, api].map(c => translateStatusAI(status, 'en', c));
  await vi.advanceTimersByTimeAsync(4000);
  expect(await second[0]).toBeNull();
  expect(await second[1]).not.toBeNull();
  expect(await translateStatusAI(status, 'en', embed)).toBeNull();
  expect(run).toHaveBeenCalledTimes(4);
});

test('a slow short post still translates in a Discord preview', async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 6000));
    return { choices: [{ message: { content: 'Just started using Twitter' } }] };
  });
  const embed = contextWith(run);
  await limitDiscordPreview(embed, () => Promise.resolve());
  const translation = translateStatusAI(status, 'en', embed);
  await vi.advanceTimersByTimeAsync(6000);

  expect((await translation)?.translated_text).toBe('Just started using Twitter');
});

test.each([
  { host: 'fxtwitter.com', limit: 7500 },
  { host: 'api.fxtwitter.com', limit: 5000 }
])(
  'a stalled section on $host drops the whole translation at $limit ms',
  async ({ host, limit }) => {
    vi.useFakeTimers();
    const paragraph = '今天是个好日子。'.repeat(21);
    const stalled = Promise.withResolvers<never>();
    const run = vi
      .fn()
      .mockResolvedValueOnce({ choices: [{ message: { content: 'First' } }] })
      .mockReturnValueOnce(stalled.promise);

    const c = contextWith(run, host);
    if (host === 'fxtwitter.com') await limitDiscordPreview(c, () => Promise.resolve());
    const translation = translateStatusAI(
      { ...status, text: `${paragraph}\n\n${paragraph}`, lang: 'zh' },
      'en',
      c
    );
    const completed = vi.fn();
    void translation.then(completed);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(completed).toHaveBeenCalledWith(null);

    expect(await translation).toBeNull();
    stalled.reject(new Error('late failure'));
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
  }
);

test('an exhausted daily allowance stops after the first model', async () => {
  const run = vi.fn(async () => {
    throw new Error('3036: Account limited: daily free allocation of 10,000 neurons used up');
  });

  expect(await translateStatusAI(status, 'en', contextWith(run))).toBeNull();
  expect(run).toHaveBeenCalledOnce();
});

test('an answer without a translation falls back to M2M100', async () => {
  const run = vi.fn(async (model: unknown) =>
    model === '@cf/meta/m2m100-1.2b'
      ? { translated_text: 'Just started using Twitter' }
      : { choices: [{ message: { reasoning_content: 'thinking' } }] }
  );

  const translation = await translateStatusAI(status, 'en', contextWith(run));

  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]?.[0]).toBe('@cf/meta/m2m100-1.2b');
  expect(translation?.translated_text).toBe('Just started using Twitter');
});

test('a translation that takes too long is dropped without trying another model', async () => {
  vi.useFakeTimers();
  const run = vi.fn(() => new Promise(() => {}));

  const translation = translateStatusAI(status, 'en', contextWith(run));
  await vi.advanceTimersByTimeAsync(5000);

  expect(await translation).toBeNull();
  expect(run).toHaveBeenCalledOnce();
});

test('a translation cut off at the token limit falls back to M2M100', async () => {
  const run = vi.fn(async (model: unknown) =>
    model === '@cf/meta/m2m100-1.2b'
      ? { translated_text: 'Just started using Twitter' }
      : { choices: [{ message: { content: 'Just started' }, finish_reason: 'length' }] }
  );

  const translation = await translateStatusAI(status, 'en', contextWith(run));

  expect(run).toHaveBeenCalledTimes(2);
  expect(translation?.translated_text).toBe('Just started using Twitter');
});

test('an M2M100 answer without text is no translation', async () => {
  const run = vi.fn(async (model: unknown) =>
    model === '@cf/meta/m2m100-1.2b' ? { translated_text: 42 } : { choices: [] }
  );

  expect(await translateStatusAI(status, 'en', contextWith(run))).toBeNull();
});

test('both models share one deadline', async () => {
  vi.useFakeTimers();
  const run = vi.fn((model: unknown) =>
    model === '@cf/meta/m2m100-1.2b'
      ? new Promise(() => {})
      : new Promise((_resolve, reject) => setTimeout(() => reject(new Error('busy')), 4000))
  );

  const translation = translateStatusAI(status, 'en', contextWith(run));
  await vi.advanceTimersByTimeAsync(5000);

  expect(run).toHaveBeenCalledTimes(2);
  expect(await translation).toBeNull();
});
