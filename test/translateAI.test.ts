import { afterEach, expect, test, vi } from 'vitest';
import type { Context } from 'hono';
import { translateStatusAI } from '../src/helpers/translateAI';

const status = { text: 'ツイッターを始めたばかり', lang: 'ja' } as APIStatus;
const contextWith = (run: (...args: unknown[]) => unknown) =>
  ({ env: { AI: { run } } }) as never as Context;

afterEach(() => {
  vi.useRealTimers();
});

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
