import { Context } from 'hono';
import type { APIMastodonStatus, APITwitterStatus } from '../realms/api/schemas';
import { Constants } from '../constants';
import { normalizeLanguage } from './language';
import { TRANSLATION_TIMEOUT_MS } from './translateAI';
import { previewTimeLeft } from './previewDeadline';

const getDomain = (): string | null => {
  const polyglotDomains: string[] = Constants.POLYGLOT_DOMAIN_LIST;
  if (polyglotDomains.length === 0) {
    return null;
  }

  return polyglotDomains[Math.floor(Math.random() * polyglotDomains.length)];
};

/* Handles translating statuses when asked! */
export const translateStatus = async (
  status: APITwitterStatus | APIBlueskyStatus | APIMastodonStatus | APIStatus,
  _language: string,
  c: Context
): Promise<PolyglotTranslation | null> => {
  const language = normalizeLanguage(_language);

  console.log('Using Polyglot translation');
  const domain = getDomain();
  if (!domain) {
    return null;
  }
  const timeout = Math.min(TRANSLATION_TIMEOUT_MS, previewTimeLeft(c, 'translation'));
  if (timeout === 0) {
    console.warn('Skipping Polyglot because the Discord preview deadline has elapsed');
    return null;
  }
  try {
    const response = await fetch(`https://${domain}/translate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${Constants.POLYGLOT_ACCESS_TOKEN}`,
        'User-Agent': Constants.FRIENDLY_USER_AGENT
      },
      /* Also covers reading the body below */
      signal: AbortSignal.timeout(timeout),
      /* Leaving out an unknown or undetermined source lets Polyglot detect it */
      body: JSON.stringify({
        text: status.text,
        source_lang: status.lang && status.lang !== 'und' ? status.lang : undefined,
        target_lang: language
      })
    });

    const data: PolyglotTranslation = await response.json();

    if (!response.ok) {
      console.error('Polyglot translation failed', data);
      return null;
    }

    console.log('Polyglot translation successful', data.translated_text);

    return data;
  } catch (error) {
    console.error('Polyglot translation failed', error);
    return null;
  }
};
