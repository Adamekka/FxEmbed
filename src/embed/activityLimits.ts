import { renderArticleToMarkdown } from '../helpers/article';
import { visibleMarkdown } from '../helpers/markdown';
import { isTombstone } from '../helpers/tombstone';
import type { APIStatusTombstone, APITwitterStatus } from '../realms/api/schemas';
import type { APIStatus } from '../types/apiStatus';
import { translatedReply } from './translatedReply';

/* The parent sits above the reply, so a long parent would push the reply itself out of view */
export const REPLY_PARENT_MAX_LENGTH = 300;

/* Discord cuts the text of an activity embed at whichever comes first. It documents neither limit,
   so they were measured with test posts in December 2026. A link counts only as its visible text. */
const MAX_LINES = 20;
export const ACTIVITY_MAX_BYTES = 1000;

/* What a line break takes: Discord turns `<br>` into two spaces and a newline, and the activity
   embed adds two invisible three-byte characters after it to keep blank lines */
const LINE_BREAK_BYTES = 9;

/**
 * Whether Discord would cut this post in the activity embed. What isn't loaded yet is estimated: a
 * missing translation of a post that `willTranslate` at its original's length, and a reply's parent
 * that's still `'notLoaded'` at its longest. Null is a parent that couldn't be loaded.
 */
export const exceedsActivityEmbed = (
  status: APIStatus,
  willTranslate: (post: APIStatus) => boolean,
  replyParent: APIStatus | APIStatusTombstone | null | 'notLoaded'
): boolean => {
  /* Stand-in for a heading, at about its usual size */
  const label = 'x'.repeat(30);
  /* A translated post shows its original too */
  const postText = (post: APIStatus, maxLength: number) => {
    const text = post.text.trim().slice(0, maxLength);
    const translation =
      post.translation?.text.trim().slice(0, maxLength) || (willTranslate(post) ? text : null);
    return translation === null ? [text] : [label, '', translation, '', label, text];
  };

  const sections: string[] = [];
  const article = (status as APITwitterStatus).article;
  const reply =
    article || replyParent === 'notLoaded' ? null : translatedReply(status, replyParent);
  if (reply) {
    /* Both translations come first, then both originals behind their authors' names */
    const parentText = (text: string) => text.trim().slice(0, REPLY_PARENT_MAX_LENGTH);
    sections.push(label, parentText(reply.parentTranslation.text), reply.translation.text.trim());
    sections.push('', label, label + parentText(reply.parent.text), label + status.text.trim());
  } else if (status.replying_to) {
    sections.push(label, '');
    if (replyParent === 'notLoaded') {
      sections.push('x'.repeat(REPLY_PARENT_MAX_LENGTH));
    } else if (replyParent && isTombstone(replyParent)) {
      sections.push(label);
    } else if (replyParent) {
      sections.push(...postText(replyParent, REPLY_PARENT_MAX_LENGTH));
    }
  }
  if (article) {
    /* The activity embed shows nothing else below an article */
    const { markdown } = renderArticleToMarkdown(article.content, {
      maxLength: Infinity,
      mediaEntities: [],
      linkEntities: false
    });
    sections.push(article.title, '', visibleMarkdown(markdown));
  } else {
    if (!reply) {
      sections.push(...postText(status, Infinity));
    }
    if (status.quote && !isTombstone(status.quote)) {
      sections.push('', label, '', ...postText(status.quote as APIStatus, Infinity));
    }
    for (const choice of status.poll?.choices ?? []) {
      sections.push('█'.repeat(16), choice.label, '');
    }
    /* Stand-in for the line of engagement counts, at about its usual size */
    sections.push('', 'x'.repeat(60));
  }

  const text = sections.join('\n');
  const lineBreaks = text.split('\n').length - 1;
  const bytes = new TextEncoder().encode(text).length + lineBreaks * (LINE_BREAK_BYTES - 1);
  return lineBreaks + 1 > MAX_LINES || bytes > ACTIVITY_MAX_BYTES;
};
