/** GraphQL `x-twitter-client-language` for inline Grok translations when a target lang is requested. */
export const buildLanguageHeaders = (
  language: string | undefined
): Record<string, string> | undefined => {
  if (typeof language !== 'string') {
    return undefined;
  }
  const normalized = normalizeLanguage(language);
  if (normalized.length === 0) {
    return undefined;
  }
  return { 'x-twitter-client-language': normalized };
};

/**
 * ISO / X pseudo language codes that do not represent a real source language.
 * @see https://devcommunity.x.com/t/unkown-language-code-qht-returned-by-api/172819/3
 */
export const NON_TRANSLATABLE_LANGUAGE_CODES = new Set([
  'unk',
  'und',
  'zxx',
  'qam', // mentions only
  'qct', // cashtags only
  'qht', // hashtags only
  'qme', // media links
  'qst' // very short text
]);

export const isTranslatableLanguageCode = (
  language: string | null | undefined
): language is string => {
  if (typeof language !== 'string') {
    return false;
  }
  const trimmed = language.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !NON_TRANSLATABLE_LANGUAGE_CODES.has(trimmed.toLowerCase());
};

/** Leading ISO language token (`en`, `zh-tw`, `zh-hant`). */
const LANGUAGE_TOKEN = /^[a-z]{2,3}(?:-[a-z]{2,4})?/;

export const normalizeLanguage = (language: string) => {
  // Discord spoiler-wrapped links append `||` to the path (`/status/id/en||`).
  language = language.trim().toLowerCase().replace(/\|+/g, '');
  const token = language.match(LANGUAGE_TOKEN);
  if (token) {
    language = token[0];
  }
  switch (language) {
    case 'zh':
    case 'cn':
    case 'zh-hans':
      language = 'zh-cn';
      break;
    case 'tw':
    case 'hk':
    case 'zh-hk':
    case 'zh-mo':
    case 'zh-hant':
      language = 'zh-tw';
      break;
    case 'jp':
      language = 'ja';
      break;
    case 'kr':
      language = 'ko';
      break;
    case 'ua':
      language = 'uk';
      break;
    default:
      break;
  }
  return language;
};

/**
 * Whether text in `sourceLanguage` already reads as `targetLanguage`. A target without a region
 * matches every regional variant (`en` matches Bluesky's `en-US`); a regional target only matches
 * itself, so `zh-tw` still translates `zh-cn`.
 */
export const languageMatchesTarget = (sourceLanguage: string, targetLanguage: string): boolean => {
  const source = normalizeLanguage(sourceLanguage);
  const target = normalizeLanguage(targetLanguage);
  return source === target || (!target.includes('-') && source.split('-')[0] === target);
};

/**
 * Whether a post should be translated into `targetLanguage`: the target is a supported code, the
 * post has text, and its language is a real one other than the target. With `detectsLanguage`
 * (Bluesky's translators), a missing or undetermined (`und`) language is left for the translator
 * to detect; without it (X, which always reports a language), such a post is skipped.
 */
export const shouldTranslatePost = ({
  sourceLanguage,
  text,
  targetLanguage,
  detectsLanguage
}: {
  sourceLanguage: string | null;
  text: string;
  targetLanguage: string;
  detectsLanguage: boolean;
}): boolean => {
  const target = normalizeLanguage(targetLanguage);
  const undetermined = sourceLanguage === null || sourceLanguage.trim().toLowerCase() === 'und';
  return (
    (target.length === 2 || target.length === 5) && // ISO 639-1 or regional (e.g. zh-tw)
    text.trim().length > 0 &&
    (undetermined
      ? detectsLanguage
      : isTranslatableLanguageCode(sourceLanguage) &&
        !languageMatchesTarget(sourceLanguage, target))
  );
};

/**
 * Match Grok/X inline translation destination codes to a requested target.
 * X often reports destination_language as bare `zh` for both Simplified and Traditional;
 * mapping that through normalizeLanguage alone would force `zh-cn` and reject `/zh-tw`.
 */
export const translationDestinationMatches = (
  destinationLanguage: string | null | undefined,
  targetLanguage: string
): boolean => {
  if (typeof destinationLanguage !== 'string') {
    return false;
  }
  const dest = destinationLanguage.trim().toLowerCase();
  if (dest.length === 0) {
    return false;
  }
  const target = normalizeLanguage(targetLanguage);
  if (normalizeLanguage(dest) === target) {
    return true;
  }
  // Bare "zh" from Grok: accept for either Chinese script target (client language header selects script).
  if (dest === 'zh' && (target === 'zh-cn' || target === 'zh-tw')) {
    return true;
  }
  return false;
};
