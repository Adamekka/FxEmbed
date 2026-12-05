import { Context } from 'hono';
import type { APIMastodonStatus, APITwitterStatus } from '../realms/api/schemas';
import i18next from 'i18next';
import { normalizeLanguage } from './language';

/* Embeds wait on translations, and chat apps give up on slow previews, so each translator gets
   this long: Polyglot on its own, and both Workers AI models together. One that runs out gives up,
   and the post shows untranslated unless the next one answers. A normal answer takes about a
   second. */
export const TRANSLATION_TIMEOUT_MS = 5000;

class TranslationTimeoutError extends Error {}

const withTranslationDeadline = <T>(work: Promise<T>, deadline: number): Promise<T> =>
  Promise.race([
    work,
    new Promise<never>((_resolve, reject) =>
      setTimeout(
        () =>
          reject(
            new TranslationTimeoutError(`Workers AI took longer than ${TRANSLATION_TIMEOUT_MS}ms`)
          ),
        Math.max(0, deadline - Date.now())
      )
    )
  ]);

/* Trying the second model would only add to the wait (a timeout), or fail the same way (error 3036:
   the account's daily allowance is used up) */
const endsTranslation = (error: unknown) =>
  error instanceof TranslationTimeoutError || String(error).includes('3036');

/* Workers AI's types don't cover this model; every field is checked before it's used */
type ChatCompletion = {
  choices?: { message?: { content?: unknown }; finish_reason?: unknown }[];
};

const translateTextLLM = async (
  text: string,
  sourceLang: string,
  targetLang: string,
  c: Context,
  deadline: number
): Promise<CFAITranslation | null> => {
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
  const response = (await withTranslationDeadline(
    c.env.AI.run('@cf/google/gemma-4-26b-a4b-it', {
      messages,
      chat_template_kwargs: { enable_thinking: false },
      /* The model's default limit is 256 tokens, which a long post's translation outgrows; only the
         tokens actually written are billed */
      max_tokens: 4096
    }),
    deadline
  )) as ChatCompletion | null;
  console.log(`translationResults`, response);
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
  return { translated_text: translatedText };
};

/* Handles translating statuses when asked! */
export const translateStatusAI = async (
  status: APITwitterStatus | APIBlueskyStatus | APIMastodonStatus | APIStatus,
  _language: string,
  c: Context
): Promise<CFAITranslation | null> => {
  const language = normalizeLanguage(_language);
  const deadline = Date.now() + TRANSLATION_TIMEOUT_MS;

  console.log('Using LLM translation');

  try {
    const response = await translateTextLLM(
      status.text ?? 'Unknown',
      status.lang ?? 'Unknown',
      language,
      c,
      deadline
    );
    return response;
  } catch (e: unknown) {
    console.error('Workers AI LLM translation failed', e);
    if (endsTranslation(e)) {
      return null;
    }
  }

  console.log('Using M2M100-1.2B translation');

  try {
    const response = (await withTranslationDeadline(
      c.env.AI.run('@cf/meta/m2m100-1.2b', {
        text: status.text,
        source_lang: status.lang,
        target_lang: language
      }),
      deadline
    )) as { translated_text?: unknown } | null;

    console.log(`translationResults`, response);
    const translatedText = response?.translated_text;
    if (typeof translatedText !== 'string' || translatedText.trim().length === 0) {
      console.error('M2M100 answered without a translation');
      return null;
    }
    return { translated_text: translatedText };
  } catch (e: unknown) {
    console.error('Unknown error while fetching from Translation API', e);
    return null;
  }
};
