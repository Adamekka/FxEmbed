import type { Context, MiddlewareHandler } from 'hono';
import type { APIMastodonStatus, APITwitterStatus } from '../realms/api/schemas';
import i18next from 'i18next';
import { normalizeLanguage } from './language';

/* A 1,369-character Chinese post took Gemma 23s, but its paragraphs in parallel took 6.5s.
   Short posts and Polyglot keep the five-second limit. */
const PARALLEL_TRANSLATION_TIMEOUT_MS = 7500;
const discordDeadlines = new WeakMap<Context, number>();

/* Discord gives the complete preview 10s. Reserve 1.5s for the initial HTML or media.
   The X embed router runs before any lookups, including those for quotes and parents,
   and is separate from the JSON APIs that can translate whole threads. */
export const limitDiscordTranslations: MiddlewareHandler = (c, next) => {
  if (c.req.header('User-Agent')?.includes('Discordbot')) {
    discordDeadlines.set(c, Date.now() + 8500);
  }
  return next();
};

export const translationTimeout = (c: Context, limit = 5000) => {
  const end = discordDeadlines.get(c);
  if (end === undefined) return limit;
  const remaining = end - Date.now();
  if (remaining <= 0) {
    console.warn('Skipping translation because the Discord preview deadline has elapsed');
    return 0;
  }
  return Math.min(limit, remaining);
};

/* UTF-8 bytes approximate translation work better than character counts across scripts.
   Aim for about 230 Chinese characters and cap requests even for very long notes. */
const PART_BYTES = 700;
const MAX_PARTS = 8;

const translationParts = (text: string): string[] => {
  const encoder = new TextEncoder();
  let remaining = encoder.encode(text).length;
  if (remaining <= PART_BYTES) return [text];

  const parts: string[] = [];
  let part = '';
  let size = 0;
  const append = (unit: string, bytes: number) => {
    /* Once eight normal parts wouldn't fit, choose the break closest to an even share of
       the remaining text so the last request doesn't get stuck with most of the post. */
    const slots = MAX_PARTS - parts.length;
    if (
      slots > 1 &&
      size + bytes > PART_BYTES &&
      size + bytes / 2 >= remaining / slots &&
      /* Segmenter can break at the '?' in a URL. Require whitespace or CJK punctuation,
         where sentences commonly touch. */
      /[\s。！？]$/u.test(part) &&
      part.trim() &&
      unit.trim()
    ) {
      parts.push(part);
      remaining -= size;
      part = '';
      size = 0;
    }
    part += unit;
    size += bytes;
  };

  /* Keep paragraphs together where possible, including their original line breaks. */
  const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
  for (const paragraph of text.split(/(?<=\n)(?![\r\n])/)) {
    const bytes = encoder.encode(paragraph).length;
    if (bytes <= PART_BYTES) {
      append(paragraph, bytes);
    } else {
      for (const { segment } of sentences.segment(paragraph)) {
        append(segment, encoder.encode(segment).length);
      }
    }
  }
  parts.push(part);
  return parts;
};

/* Workers AI's types don't cover this model; every field is checked before it's used */
type ChatCompletion = {
  choices?: { message?: { content?: unknown }; finish_reason?: unknown }[];
};

const translateTextLLM = async (
  text: string,
  sourceLang: string,
  targetLang: string,
  c: Context
): Promise<string> => {
  /* Names can come out blank before i18next has loaded its resources, so the code is always
     given too */
  const languageName = (code: string) => {
    const name = i18next.t(`language_${code}`, { lng: 'en' });
    return name && name !== `language_${code}` ? `${name} (${code})` : code;
  };
  const messages = [
    {
      role: 'system',
      content: `You are a translation assistant. You will be given text from a social media post and you will need to translate it to the target language as accurately as possible.
Do not include any other text in your response.
Do not introduce new information not present in the original text.
Hashtags, usernames, and similar content should be kept in the original language.
Maintain the original text's emojis, punctuation, whitespaces, and line breaks.

The source language is ${languageName(sourceLang)}.
The target language is ${languageName(targetLang)}.`
    },
    {
      role: 'user',
      content: `${text}`
    }
  ];
  /* Gemma 4 thinks before answering by default, which took ~10 seconds and ~400 tokens for a short
     post; without it the answer takes about a second and ~20 tokens */
  const response = (await c.env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
    messages,
    chat_template_kwargs: { enable_thinking: false },
    /* The model's default limit is 256 tokens, which a long post's translation outgrows; only the
         tokens actually written are billed */
    max_tokens: 4096
  })) as ChatCompletion | null;
  // An OpenAI-style chat completion
  const choice = response?.choices?.[0];
  const translatedText = choice?.message?.content;
  if (typeof translatedText !== 'string' || translatedText.trim().length === 0) {
    throw new Error('Workers AI answered without a translation');
  }
  // A translation cut off at the token limit would show as if it were the whole post
  if (choice?.finish_reason === 'length') {
    throw new Error('Workers AI cut the translation off at the token limit');
  }
  return translatedText;
};

/* Handles translating statuses when asked! */
export const translateStatusAI = async (
  status: APITwitterStatus | APIBlueskyStatus | APIMastodonStatus | APIStatus,
  _language: string,
  c: Context
): Promise<CFAITranslation | null> => {
  const language = normalizeLanguage(_language);
  const parts = translationParts(status.text);
  const timeout =
    parts.length > 1
      ? translationTimeout(c, PARALLEL_TRANSLATION_TIMEOUT_MS)
      : translationTimeout(c);
  if (timeout === 0) return null;
  let finished = false;
  const translatePart = async (part: string) => {
    const text = part.trim();
    try {
      return await translateTextLLM(text, status.lang ?? 'Unknown', language, c);
    } catch (error) {
      /* An in-flight request can fail after the deadline. Don't start another model then,
         or when both models share the exhausted account allowance (3036). */
      if (finished || String(error).includes('3036')) throw error;
      console.error('Workers AI LLM translation failed', error);
    }

    const response = (await c.env.AI.run('@cf/meta/m2m100-1.2b', {
      text,
      source_lang: status.lang,
      target_lang: language
    })) as { translated_text?: unknown } | null;

    const translatedText = response?.translated_text;
    if (typeof translatedText !== 'string' || translatedText.trim().length === 0) {
      throw new Error('M2M100 answered without a translation');
    }
    return translatedText;
  };

  /* All parts and their fallbacks share one deadline. A partial translation would look complete. */
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => deadline.reject(new Error(`Workers AI took longer than ${timeout}ms`)),
    timeout
  );
  try {
    const results = await Promise.race([Promise.all(parts.map(translatePart)), deadline.promise]);
    const translated = results.map((result, index) => {
      if (index === results.length - 1) return result.trim();
      /* Restore line breaks and indentation on both sides of the split. Chinese sentences
         often touch, so give their English translations a word boundary. */
      const before = parts[index];
      const after = parts[index + 1];
      const separator =
        before.slice(before.trimEnd().length) +
        after.slice(0, after.length - after.trimStart().length);
      return result.trim() + (separator || ' ');
    });
    return { translated_text: translated.join('') };
  } catch (error) {
    console.error('Workers AI translation failed', { parts: parts.length }, error);
    return null;
  } finally {
    finished = true;
    clearTimeout(timer);
  }
};
