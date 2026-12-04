import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildAPIBlueskyPost } from '@fxembed/atmosphere/providers/bluesky/processor';
import type { BlueskyBuildHost } from '@fxembed/atmosphere/providers/bluesky/build-host';
import {
  getBlueskyProviderEnv,
  setBlueskyProviderEnv
} from '@fxembed/atmosphere/providers/bluesky-runtime';

const originalEnv = getBlueskyProviderEnv();

beforeEach(() => {
  setBlueskyProviderEnv({ polyglotDomainList: ['translation.example'] });
});

afterEach(() => {
  setBlueskyProviderEnv(originalEnv);
});

const makeHost = (
  sourceLang: string | undefined,
  translatedText = 'translated'
): BlueskyBuildHost => ({
  t: key => key,
  aiEnabled: true,
  translatePolyglot: vi.fn(async () => ({
    translated_text: translatedText,
    source_lang: sourceLang,
    provider: 'polyglot'
  })),
  translateAI: vi.fn(async () => ({ translated_text: 'ai translated' }))
});

const makePost = (langs: string[] | undefined, text = 'some text') =>
  ({
    uri: 'at://did:plc:abc/app.bsky.feed.post/3kabc',
    cid: 'cid',
    indexedAt: '2026-01-01T00:00:00.000Z',
    author: { did: 'did:plc:abc', handle: 'alice.bsky.social' },
    record: { text, createdAt: '2026-01-01T00:00:00.000Z', langs }
  }) as unknown as BlueskyPost;

describe('Bluesky translation', () => {
  test('skips posts already in a regional variant of the target', async () => {
    const host = makeHost('en');
    const status = await buildAPIBlueskyPost(host, makePost(['en-US']), 'en');

    expect(host.translatePolyglot).not.toHaveBeenCalled();
    expect(status.translation).toBeFalsy();
  });

  test('translates posts in another language', async () => {
    const host = makeHost('ja');
    const status = await buildAPIBlueskyPost(host, makePost(['ja']), 'en');

    expect(status.translation?.text).toBe('translated');
    expect(status.translation?.source_lang).toBe('ja');
  });

  test('drops the translation when a post without a language is detected as the target', async () => {
    const host = makeHost('en');
    const status = await buildAPIBlueskyPost(host, makePost(undefined), 'en');

    expect(host.translatePolyglot).toHaveBeenCalledOnce();
    expect(host.translateAI).not.toHaveBeenCalled();
    expect(status.translation).toBeFalsy();
  });

  test.each([
    ['empty text', ['ja'], ''],
    ['a non-linguistic declared language', ['zxx'], 'some text']
  ])('skips posts with %s', async (_label, langs, text) => {
    const host = makeHost('ja');
    const status = await buildAPIBlueskyPost(host, makePost(langs, text), 'en');

    expect(host.translatePolyglot).not.toHaveBeenCalled();
    expect(host.translateAI).not.toHaveBeenCalled();
    expect(status.translation).toBeFalsy();
  });

  test('drops a translation whose source language is unknown', async () => {
    const host = makeHost(undefined);
    const status = await buildAPIBlueskyPost(host, makePost(undefined), 'en');

    expect(host.translatePolyglot).toHaveBeenCalledOnce();
    expect(host.translateAI).not.toHaveBeenCalled();
    expect(status.translation).toBeFalsy();
  });

  test('labels a translation without a detected source with the declared language', async () => {
    const host = makeHost(undefined);
    const status = await buildAPIBlueskyPost(host, makePost(['ja']), 'en');

    expect(status.translation?.source_lang).toBe('ja');
  });

  test('a blank Polyglot translation falls back to Workers AI', async () => {
    const host = makeHost('ja', ' ');
    const status = await buildAPIBlueskyPost(host, makePost(['ja']), 'en');

    expect(host.translateAI).toHaveBeenCalledOnce();
    expect(status.translation?.text).toBe('ai translated');
  });

  test('a blank Polyglot translation of an undeclared post falls back to Workers AI with the detected language', async () => {
    const host = makeHost('ja', ' ');
    const status = await buildAPIBlueskyPost(host, makePost(undefined), 'en');

    expect(host.translateAI).toHaveBeenCalledWith(expect.objectContaining({ lang: 'ja' }), 'en');
    expect(status.translation?.text).toBe('ai translated');
    expect(status.translation?.source_lang).toBe('ja');
  });

  test.each([
    ['a one-character post', ['ja'], '猫'],
    ['a post tagged und', ['und'], 'some text']
  ])('translates %s', async (_label, langs, text) => {
    const host = makeHost('ja');
    const status = await buildAPIBlueskyPost(host, makePost(langs, text), 'en');

    expect(host.translatePolyglot).toHaveBeenCalledOnce();
    expect(status.translation?.text).toBe('translated');
  });
});
