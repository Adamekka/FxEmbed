import { beforeAll, expect, test } from 'vitest';
import i18next from 'i18next';
import icu from 'i18next-icu';
import translationResources from '../i18n/resources';
import {
  hasShownTranslation,
  labelLanguage,
  parseLanguageSuffix,
  translatedFromLabel
} from '../src/helpers/language';
import type { APIStatus } from '../src/types/apiStatus';
import '../src/strings';

beforeAll(async () => {
  await i18next.use(icu).init({ lng: 'en', resources: translationResources, fallbackLng: 'en' });
});

test.each([
  ['ja', 'Japanese'],
  ['zh-cn', 'Chinese'],
  ['pt-br', 'Portuguese'],
  ['PT-BR', 'Portuguese']
])('translatedFromLabel names %s', (code, name) => {
  expect(translatedFromLabel(code)).toBe(`Translated from ${name}`);
});

test('translatedFromLabel falls back to the runtime language name', () => {
  expect(translatedFromLabel('id')).toBe('Translated from Indonesian');
});

test.each([
  [undefined, { kind: 'none' }],
  ['original', { kind: 'original' }],
  ['original||', { kind: 'original' }],
  ['ORIGINAL%7C%7C', { kind: 'original' }],
  ['original-text', { kind: 'none' }],
  ['de', { kind: 'language', language: 'de' }],
  ['zh-TW||', { kind: 'language', language: 'zh-tw' }],
  ['zh-hant', { kind: 'language', language: 'zh-tw' }],
  ['jp', { kind: 'language', language: 'ja' }],
  ['quotes', { kind: 'none' }],
  ['12345', { kind: 'none' }],
  ['ja2', { kind: 'none' }]
])('parseLanguageSuffix reads %s', (suffix, expected) => {
  expect(parseLanguageSuffix(suffix)).toEqual(expected);
});

test('labelLanguage follows the translation only when it is shown or was asked for', () => {
  const label = (target: string | undefined, automatic: boolean, translated: boolean) =>
    labelLanguage({ target, automatic, translated, postLanguage: 'ja' });
  expect(label('en', true, true)).toBe('en');
  expect(label('en', true, false)).toBe('ja');
  expect(label('de', false, false)).toBe('de');
  expect(label(undefined, false, false)).toBe('ja');
});

test('hasShownTranslation counts a translated quote', () => {
  const translation = {
    text: 'translated',
    source_lang: 'ja',
    source_lang_en: 'Japanese',
    target_lang: 'en',
    provider: 'grok'
  };
  expect(hasShownTranslation({ translation } as APIStatus)).toBe(true);
  expect(hasShownTranslation({ quote: { type: 'status', translation } } as APIStatus)).toBe(true);
  expect(hasShownTranslation({ quote: { type: 'status' } } as APIStatus)).toBe(false);
  expect(hasShownTranslation({} as APIStatus)).toBe(false);
});
