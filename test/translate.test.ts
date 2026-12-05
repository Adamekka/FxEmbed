import { afterEach, expect, test, vi } from 'vitest';
import type { Context } from 'hono';
import { translateStatus } from '../src/helpers/translate';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a Polyglot answer that stalls mid-body leaves the post untranslated', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(10));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      // Headers arrive, then the body never finishes; like fetch, the stream fails on abort.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"translated_text":'));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        }
      });
      return new Response(body, { status: 200 });
    })
  );

  const status = { text: 'ツイッターを始めたばかり', lang: 'ja' } as APIStatus;
  expect(await translateStatus(status, 'en', {} as Context)).toBeNull();
});
