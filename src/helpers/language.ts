import i18next from 'i18next';

import { normalizeLanguage } from '@fxembed/atmosphere/helpers';

export {
  buildLanguageHeaders,
  isTranslatableLanguageCode,
  languageMatchesTarget,
  normalizeLanguage,
  shouldTranslatePost,
  translationDestinationMatches
} from '@fxembed/atmosphere/helpers';

/**
 * "Translated from {language}" in the current i18next language. Translators report codes like
 * `pt-br` or `zh-cn`, while the resources name `language_pt` and `language_zh-CN`, so this tries
 * the exact code, the resource spelling, then the base language, then the runtime's own name.
 */
export const translatedFromLabel = (sourceLanguage: string): string => {
  const code = sourceLanguage.trim().toLowerCase();
  const [base, region] = code.split('-');
  const key = [code, region ? `${base}-${region.toUpperCase()}` : null, base]
    .map(candidate => (candidate ? `language_${candidate}` : null))
    .find(candidate => candidate !== null && i18next.exists(candidate));
  let name = code;
  if (key) {
    name = i18next.t(key);
  } else {
    try {
      name = new Intl.DisplayNames([i18next.language], { type: 'language' }).of(code) ?? code;
    } catch {
      /* Not a code the runtime knows either, so show it as reported */
    }
  }
  return i18next.t('translatedFrom').format({ language: name });
};

/** What a link's trailing language segment asks for */
export type LanguageSuffix =
  { kind: 'none' } | { kind: 'original' } | { kind: 'language'; language: string };

/**
 * Reads a link's trailing segment. `/original` turns automatic translation off; a whole 2-letter
 * or regional code (or an alias such as `jp` or `zh-hant`) names a language. Anything else, like
 * X's own `/quotes` or `/likes`, or `/12345`, names nothing. Discord spoiler links append `||`,
 * sometimes percent-encoded.
 */
export const parseLanguageSuffix = (suffix: string | undefined): LanguageSuffix => {
  if (suffix === undefined) {
    return { kind: 'none' };
  }
  const segment = suffix
    .trim()
    .toLowerCase()
    .replace(/(?:\||%7c)+$/, '');
  if (segment === 'original') {
    return { kind: 'original' };
  }
  if (!/^[a-z]{2}(?:-[a-z]{2,4})?$/.test(segment)) {
    return { kind: 'none' };
  }
  const language = normalizeLanguage(segment);
  return language.length === 2 || language.length === 5
    ? { kind: 'language', language }
    : { kind: 'none' };
};

/** Whether an embed of this post shows a translation: the post's own, or its quote's */
export const hasShownTranslation = (status: {
  translation?: unknown;
  quote?: { type?: string; translation?: unknown } | null;
}): boolean =>
  status.translation !== undefined ||
  (status.quote?.type !== 'tombstone' && status.quote?.translation !== undefined);

/**
 * The language embed labels use: the translation target when the link asked for it or when a
 * translation is shown, else the post's own language.
 */
export const labelLanguage = ({
  target,
  automatic,
  translated,
  postLanguage
}: {
  target: string | undefined;
  automatic: boolean;
  translated: boolean;
  postLanguage: string | null | undefined;
}): string =>
  normalizeLanguage(
    (target !== undefined && (!automatic || translated) ? target : postLanguage) ?? 'en'
  );
