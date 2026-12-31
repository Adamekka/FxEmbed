import { isTranslatableLanguageCode, normalizeLanguage } from '../helpers/language';
import { isTombstone } from '../helpers/tombstone';
import type { APIStatusTombstone } from '../realms/api/schemas';
import type { APIStatus } from '../types/apiStatus';

/** How a post's original text is attributed when it shares a heading with another one */
export const originalAuthorLabel = ({ author }: APIStatus): string =>
  author.name.trim() || `@${author.screen_name}`;

/**
 * A reply and the post it answers when both were translated from the same language, else null.
 * Embeds show both translations first then, and both originals under one heading below.
 */
export const translatedReply = (
  status: APIStatus,
  replyParent: APIStatus | APIStatusTombstone | null
) => {
  const { translation } = status;
  if (
    !status.replying_to ||
    !replyParent ||
    isTombstone(replyParent) ||
    !replyParent.translation?.text.trim() ||
    !translation?.text.trim()
  ) {
    return null;
  }
  // A shared heading names the language without attributing one author's region to both.
  const baseLanguage = (code: string) => normalizeLanguage(code).split('-')[0];
  const source = baseLanguage(translation.source_lang);
  return isTranslatableLanguageCode(source) &&
    source === baseLanguage(replyParent.translation.source_lang)
    ? { source, translation, parent: replyParent, parentTranslation: replyParent.translation }
    : null;
};
