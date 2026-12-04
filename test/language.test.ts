import { expect, test } from 'vitest';
import {
  buildLanguageHeaders,
  isTranslatableLanguageCode,
  languageMatchesTarget,
  shouldTranslatePost,
  NON_TRANSLATABLE_LANGUAGE_CODES,
  normalizeLanguage,
  translationDestinationMatches
} from '@fxembed/atmosphere/helpers';

test('NON_TRANSLATABLE_LANGUAGE_CODES includes X pseudo language codes', () => {
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('qht')).toBe(true);
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('qam')).toBe(true);
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('qct')).toBe(true);
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('qme')).toBe(true);
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('qst')).toBe(true);
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('zxx')).toBe(true);
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('unk')).toBe(true);
  expect(NON_TRANSLATABLE_LANGUAGE_CODES.has('und')).toBe(true);
});

test('isTranslatableLanguageCode accepts real language codes', () => {
  expect(isTranslatableLanguageCode('en')).toBe(true);
  expect(isTranslatableLanguageCode('ja')).toBe(true);
  expect(isTranslatableLanguageCode('zh-cn')).toBe(true);
});

test('isTranslatableLanguageCode rejects pseudo and unknown language codes', () => {
  for (const code of NON_TRANSLATABLE_LANGUAGE_CODES) {
    expect(isTranslatableLanguageCode(code)).toBe(false);
    expect(isTranslatableLanguageCode(code.toUpperCase())).toBe(false);
  }

  expect(isTranslatableLanguageCode('')).toBe(false);
  expect(isTranslatableLanguageCode(null)).toBe(false);
  expect(isTranslatableLanguageCode(undefined)).toBe(false);
});

test('normalizeLanguage strips Discord spoiler markers from language codes', () => {
  expect(normalizeLanguage('en||')).toBe('en');
  expect(normalizeLanguage('EN||')).toBe('en');
  expect(normalizeLanguage('zh-tw||')).toBe('zh-tw');
  expect(normalizeLanguage('zh-hant||')).toBe('zh-tw');
  expect(normalizeLanguage('jp||')).toBe('ja');
  expect(normalizeLanguage('en%7c%7c')).toBe('en');
  expect(normalizeLanguage('||')).toBe('');
});

test('buildLanguageHeaders uses sanitized language codes', () => {
  expect(buildLanguageHeaders('en||')).toEqual({ 'x-twitter-client-language': 'en' });
  expect(buildLanguageHeaders('||')).toBeUndefined();
});

test('normalizeLanguage maps Traditional Chinese aliases to zh-tw', () => {
  expect(normalizeLanguage('zh-tw')).toBe('zh-tw');
  expect(normalizeLanguage('zh-TW')).toBe('zh-tw');
  expect(normalizeLanguage('tw')).toBe('zh-tw');
  expect(normalizeLanguage('zh-hk')).toBe('zh-tw');
  expect(normalizeLanguage('hk')).toBe('zh-tw');
  expect(normalizeLanguage('zh-hant')).toBe('zh-tw');
  expect(normalizeLanguage('zh')).toBe('zh-cn');
  expect(normalizeLanguage('zh-cn')).toBe('zh-cn');
  expect(normalizeLanguage('zh-hans')).toBe('zh-cn');
});

test('translationDestinationMatches accepts bare zh for Chinese targets', () => {
  expect(translationDestinationMatches('zh', 'zh-tw')).toBe(true);
  expect(translationDestinationMatches('zh', 'zh-cn')).toBe(true);
  expect(translationDestinationMatches('zh-tw', 'zh-tw')).toBe(true);
  expect(translationDestinationMatches('zh-TW', 'zh-hk')).toBe(true);
  expect(translationDestinationMatches('zh-cn', 'zh-tw')).toBe(false);
  expect(translationDestinationMatches('en', 'zh-tw')).toBe(false);
  expect(translationDestinationMatches(null, 'zh-tw')).toBe(false);
});

test('languageMatchesTarget treats regional variants as the bare target language', () => {
  expect(languageMatchesTarget('en', 'en')).toBe(true);
  expect(languageMatchesTarget('en-US', 'en')).toBe(true);
  expect(languageMatchesTarget('EN-gb', 'en')).toBe(true);
  expect(languageMatchesTarget('ja', 'en')).toBe(false);
  expect(languageMatchesTarget('', 'en')).toBe(false);
});

test('languageMatchesTarget keeps regional targets distinct', () => {
  expect(languageMatchesTarget('zh-tw', 'zh-tw')).toBe(true);
  expect(languageMatchesTarget('zh-hant', 'zh-tw')).toBe(true);
  expect(languageMatchesTarget('zh-cn', 'zh-tw')).toBe(false);
  expect(languageMatchesTarget('pt', 'pt-br')).toBe(false);
});

test('shouldTranslatePost needs text, a real source language and a supported target', () => {
  const x = (sourceLanguage: string | null, text: string, targetLanguage = 'en') =>
    shouldTranslatePost({ sourceLanguage, text, targetLanguage, detectsLanguage: false });
  expect(x('ja', 'こんにちは')).toBe(true);
  expect(x('ja', '猫')).toBe(true);
  expect(x('en-US', 'some text')).toBe(false);
  expect(x('zxx', 'https://t.co/x')).toBe(false);
  expect(x('ja', ' ')).toBe(false);
  expect(x('ja', 'こんにちは', 'quo')).toBe(false);
  expect(x(null, 'some text')).toBe(false);
  expect(x('und', 'some text')).toBe(false);
});

test('shouldTranslatePost leaves a missing or undetermined language to translators that detect it', () => {
  const bluesky = (sourceLanguage: string | null) =>
    shouldTranslatePost({
      sourceLanguage,
      text: 'some text',
      targetLanguage: 'en',
      detectsLanguage: true
    });
  expect(bluesky(null)).toBe(true);
  expect(bluesky('und')).toBe(true);
  expect(bluesky('zxx')).toBe(false);
});
