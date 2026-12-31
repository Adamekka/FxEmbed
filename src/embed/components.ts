import { Context } from 'hono';
import i18next from 'i18next';
import { replyOriginalsLabel, translatedFromLabel } from '../helpers/language';
import { Constants } from '../constants';
import { DataProvider } from '../enum';
import { Experiment, experimentCheck } from '../experiments';
import { bestArticleVideoMp4, renderArticleToMarkdown } from '../helpers/article';
import { getBranding, type Branding } from '../helpers/branding';
import { shouldTranscodeGif } from '../helpers/giftranscode';
import {
  escapeMarkdown,
  formatTextMarkdown,
  formatTextMarkdownWithin,
  markdownBlockquote,
  markdownLink,
  truncateBetweenTokens,
  visibleMarkdown
} from '../helpers/markdown';
import { isTombstone, tombstoneMessageForReason } from '../helpers/tombstone';
import { formatNumber, truncateWithEllipsis } from '../helpers/utils';
import type { APIReplyingTo, APIStatusTombstone, APITwitterStatus } from '../realms/api/schemas';
import type { APIStatus } from '../types/apiStatus';
import type { InputFlags } from '../types/types';
import { ACTIVITY_MAX_BYTES, REPLY_PARENT_MAX_LENGTH } from './activityLimits';
import { originalAuthorLabel, translatedReply } from './translatedReply';

/* Discord component embeds: a JSON payload of message components in the page <head> that
   Discord renders in place of the standard link preview. The OG tags stay as the fallback.

   https://github.com/discord/discord-api-docs/blob/main/developers/link-previews/component-embeds.mdx */

export enum ComponentType {
  ActionRow = 1,
  Button = 2,
  Section = 9,
  TextDisplay = 10,
  Thumbnail = 11,
  MediaGallery = 12,
  Separator = 14,
  Container = 17
}

/* Component embeds only allow link buttons */
const BUTTON_STYLE_LINK = 5;

type UnfurledMediaItem = { url: string };

type TextDisplayComponent = { type: ComponentType.TextDisplay; content: string };

type ThumbnailComponent = {
  type: ComponentType.Thumbnail;
  media: UnfurledMediaItem;
  description?: string;
};

type ButtonComponent = {
  type: ComponentType.Button;
  style: typeof BUTTON_STYLE_LINK;
  url: string;
  label: string;
};

type SectionComponent = {
  type: ComponentType.Section;
  components: TextDisplayComponent[];
  accessory: ThumbnailComponent | ButtonComponent;
};

type MediaGalleryItem = { media: UnfurledMediaItem; description?: string; spoiler?: boolean };

type MediaGalleryComponent = { type: ComponentType.MediaGallery; items: MediaGalleryItem[] };

type SeparatorComponent = { type: ComponentType.Separator; divider?: boolean; spacing?: 1 | 2 };

type ContainerChild =
  TextDisplayComponent | SectionComponent | MediaGalleryComponent | SeparatorComponent;

type ContainerComponent = {
  type: ComponentType.Container;
  accent_color?: number;
  components: ContainerChild[];
};

export type ComponentEmbedPayload = { component: ContainerComponent };

/* Discord rejects the whole payload past these and shows the next best embed on the page */
const MAX_COMPONENTS = 40;
/* The JSON as UTF-8, where an escape like \u003c counts at its full length */
const MAX_PAYLOAD_BYTES = 3000;
/* In all galleries together */
const MAX_GALLERY_ITEMS = 10;
const MAX_MEDIA_URL_LENGTH = 2048;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_BUTTON_LABEL_LENGTH = 80;

/* Our own limits, so the post body gets most of the payload. A quote and a reply's parent start
   at the minimum and only grow into what the body leaves over. */
const NESTED_POST_MIN_LENGTH = 150;
const COMMUNITY_NOTE_MAX_LENGTH = 400;
/* The shortest body worth trying. Whether it shows enough also depends on the quote and parent. */
const BODY_MIN_LENGTH = 100;
const ORIGINAL_TEXT_MIN_LENGTH = 100;
const POLL_BAR_LENGTH = 24;

/** Flags that ask for a specific kind of embed (direct media, gallery, old embeds, API) opt out. */
export const allowsComponentEmbed = (userAgent: string, flags: InputFlags): boolean =>
  userAgent.includes('Discordbot') &&
  !flags.direct &&
  !flags.gallery &&
  !flags.api &&
  !flags.noActivity &&
  !flags.archive;

/** Decided before the post is fetched. `COMPONENT_EMBED` turns component embeds on for all posts. */
export const getShouldUseComponentEmbed = (userAgent: string, flags: InputFlags): boolean =>
  experimentCheck(Experiment.COMPONENT_EMBED, allowsComponentEmbed(userAgent, flags));

/** External players and broadcasts stay on the player meta tags, which a component embed would replace. */
export const keepsClassicPlayerEmbed = (status: APIStatus): boolean =>
  (status.media?.all?.length ?? 0) <= 0 &&
  !!(status.media?.external?.url || status.media?.broadcast?.stream?.url);

const PLATFORM_NAMES: Partial<Record<DataProvider, string>> = {
  [DataProvider.Bluesky]: 'Bluesky',
  [DataProvider.TikTok]: 'TikTok',
  [DataProvider.Instagram]: 'Instagram'
};

/** Name the platform the way the link does: "Twitter" on fxtwitter.com / twittpr.com, "X" on fixupx.com */
const getPlatformName = (provider: DataProvider, flags: InputFlags): string | undefined =>
  provider === DataProvider.Twitter
    ? flags.isXDomain === false
      ? 'Twitter'
      : 'X'
    : PLATFORM_NAMES[provider];

const textDisplay = (content: string): TextDisplayComponent => ({
  type: ComponentType.TextDisplay,
  content
});

const isUsableMediaUrl = (url: string | null | undefined): url is string =>
  !!url && /^https?:\/\//.test(url) && url.length <= MAX_MEDIA_URL_LENGTH;

const galleryItem = (url: string, description?: string | null): MediaGalleryItem => ({
  media: { url },
  ...(description ? { description: truncateWithEllipsis(description, MAX_DESCRIPTION_LENGTH) } : {})
});

/** Null for media without a web address. Media a component embed can't show throws instead of being
    left out, because the page's other embeds still have it. */
const postMediaItem = (
  url: string | null | undefined,
  description?: string | null
): MediaGalleryItem | null => {
  if (url && url.length > MAX_MEDIA_URL_LENGTH) {
    throw new Error('Media URL is too long for a component embed');
  }
  return isUsableMediaUrl(url) ? galleryItem(url, description) : null;
};

const gallery = (items: MediaGalleryItem[], maxItems: number): MediaGalleryComponent | null =>
  items.length > 0 ? { type: ComponentType.MediaGallery, items: items.slice(0, maxItems) } : null;

/** Same media URL handling as the activity embed (GIF transcodes, video redirect workaround) */
const statusMediaItem = (
  c: Context,
  media: APIPhoto | APIVideo,
  provider: DataProvider
): MediaGalleryItem | null => {
  let url = media.url;
  if (media.type === 'gif' && media.format !== 'image/gif') {
    const transcodeUrl = (media as APIPhoto).transcode_url;
    if (transcodeUrl && shouldTranscodeGif(c)) {
      url = transcodeUrl;
    }
  } else if (
    media.type === 'video' &&
    provider !== DataProvider.TikTok &&
    provider !== DataProvider.Instagram &&
    experimentCheck(Experiment.VIDEO_REDIRECT_WORKAROUND, !!Constants.API_HOST_LIST)
  ) {
    url = `https://${Constants.API_HOST_LIST[0]}/2/go?url=${encodeURIComponent(url)}`;
  }
  return postMediaItem(url, (media as APIPhoto).altText);
};

const statusMediaItems = (
  c: Context,
  status: APIStatus,
  flags: InputFlags,
  mediaNumber?: number
): MediaGalleryItem[] => {
  const all = status.media?.all ?? [];
  const selected = mediaNumber ? all[mediaNumber - 1] : undefined;
  if (selected) {
    const item = statusMediaItem(c, selected, status.provider);
    return item ? [item] : [];
  }
  const mosaicUrl = status.media?.mosaic?.formats?.jpeg;
  if (flags.forceMosaic && all.length > 1 && isUsableMediaUrl(mosaicUrl)) {
    return [galleryItem(mosaicUrl)];
  }
  return all
    .map(media => statusMediaItem(c, media, status.provider))
    .filter((item): item is MediaGalleryItem => item !== null);
};

const articleMediaItem = (media: TwitterApiMedia): MediaGalleryItem | null => {
  if (media.media_info.__typename === 'ApiImage') {
    return postMediaItem(media.media_info.original_img_url);
  }
  const video = media.media_info as TwitterApiVideo;
  const best = bestArticleVideoMp4(video);
  if (!best) {
    throw new Error('Article video has no MP4 for a component embed');
  }
  return postMediaItem(best.url, video.ext_alt_text);
};

const replyingToLink = (status: APIStatus, replyingTo: APIReplyingTo): string => {
  const label =
    replyingTo.screen_name === status.author.screen_name
      ? i18next.t('threadPartHeader').format({ screen_name: replyingTo.screen_name })
      : i18next.t('replyingTo').format({ screen_name: replyingTo.screen_name });
  const url = replyingTo.url ?? replyingTo.profile_url;
  return `↩ ${url ? markdownLink(escapeMarkdown(label), url) : escapeMarkdown(label)}`;
};

/** A reply names who it answers, unless the post it answers is shown below the header */
const authorHeader = (status: APIStatus, showsReplyParent: boolean): string => {
  const { author } = status;
  const name = escapeMarkdown(author.name || author.screen_name || '');
  const lines = [`### ${author.url ? markdownLink(name, author.url) : name}\n`];
  if (author.screen_name) {
    lines.push(`-# @${escapeMarkdown(author.screen_name)}`);
  }
  if (status.replying_to && !showsReplyParent) {
    lines.push(`-# ${replyingToLink(status, status.replying_to)}`);
  }
  return lines.join('\n');
};

const translationHeader = (status: APIStatus): string =>
  `-# 📑 ${escapeMarkdown(translatedFromLabel(status.translation?.source_lang ?? ''))}`;

/* The parent is only context. Its text is shortened before formatting, so links and escapes don't count
   towards its limit. */
const shortenReplyParent = (text: string): string =>
  truncateBetweenTokens(text, REPLY_PARENT_MAX_LENGTH);

/** Post text, with the translation first and the original quoted below when there's room */
const statusBody = (status: APIStatus, maxLength: number): string => {
  if (!status.translation?.text) {
    return formatTextMarkdownWithin(status.text, status.provider, maxLength).markdown;
  }
  const header = translationHeader(status);
  const translated = formatTextMarkdownWithin(
    status.translation.text,
    status.provider,
    maxLength - header.length - 1
  ).markdown;
  let body = `${header}\n${translated}`;

  const originalHeader = `**${escapeMarkdown(i18next.t('ivOriginalText'))}**\n`;
  /* Every line of the original gets a `> ` prefix, so leave some slack for those */
  const originalRoom = maxLength - body.length - originalHeader.length - 2;
  if (originalRoom >= ORIGINAL_TEXT_MIN_LENGTH && status.text.trim()) {
    const original = formatTextMarkdownWithin(
      status.text,
      status.provider,
      originalRoom - status.text.split('\n').length * 2
    ).markdown;
    body += `\n\n${markdownBlockquote(originalHeader + original)}`;
  }
  return body;
};

/** A translated reply's text: its whole translation, then its original and that of the post it answers
    under one heading */
const groupedReplyBody = (
  status: APIStatus,
  { source, translation, parent }: NonNullable<ReturnType<typeof translatedReply>>,
  originalLength: number,
  parentLength: number
): string => {
  const translated = formatTextMarkdown(translation.text, status.provider);
  const original = (post: APIStatus, text: string, maxLength: number) =>
    `**${escapeMarkdown(originalAuthorLabel(post))}** ` +
    formatTextMarkdownWithin(text, post.provider, maxLength).markdown;
  const originals = [
    `**${escapeMarkdown(replyOriginalsLabel(source))}**`,
    original(parent, shortenReplyParent(parent.text), parentLength),
    original(status, status.text, originalLength)
  ];
  return `${translated}\n\n${markdownBlockquote(originals.join('\n'))}`;
};

const postArticle = (status: APIStatus): APITwitterStatus['article'] =>
  status.provider === DataProvider.Twitter ? (status as APITwitterStatus).article : undefined;

/** The post's own text: its article when it has one */
const postBody = (
  status: APIStatus,
  maxLength: number
): { markdown: string; articleMedia: TwitterApiMedia[] } => {
  const article = postArticle(status);
  if (!article) {
    return { markdown: statusBody(status, maxLength), articleMedia: [] };
  }
  const { markdown, collectedMedia } = renderArticleToMarkdown(article.content, {
    maxLength,
    mediaEntities: article.media_entities ?? []
  });
  return { markdown, articleMedia: collectedMedia };
};

/** A post shown inside another one. A translated post shows the translation, then the original,
    like the main post. */
const nestedPostBlock = (heading: string, post: APIStatus, maxLength: number): string => {
  const toMarkdown = (text: string) =>
    formatTextMarkdownWithin(text, post.provider, maxLength).markdown;
  const body = post.translation?.text
    ? `\n${translationHeader(post)}\n${toMarkdown(post.translation.text)}` +
      (post.text.trim()
        ? `\n\n**${escapeMarkdown(i18next.t('ivOriginalText'))}**\n${toMarkdown(post.text)}`
        : '')
    : post.text.trim()
      ? `\n${toMarkdown(post.text)}`
      : '';
  return markdownBlockquote(`**${heading}**${body}`);
};

const quoteBlock = (quote: APIStatus | APIStatusTombstone, maxLength: number): string => {
  if (isTombstone(quote)) {
    return markdownBlockquote(
      `*${escapeMarkdown(`${i18next.t('quotedFromTombstone')}: ${quote.message}`)}*`
    );
  }
  const heading = escapeMarkdown(
    i18next.t('quotedFrom').format({
      name: quote.author?.name ?? '',
      screen_name: quote.author?.screen_name ?? ''
    })
  );
  return nestedPostBlock(quote.url ? markdownLink(heading, quote.url) : heading, quote, maxLength);
};

/** The post a reply answers, shown above it like in the activity embed */
const replyParentBlock = (
  status: APIStatus,
  replyingTo: APIReplyingTo,
  parent: APIStatus | APIStatusTombstone,
  maxLength: number
): string => {
  if (isTombstone(parent)) {
    const message = escapeMarkdown(tombstoneMessageForReason(parent.reason));
    return markdownBlockquote(`**${replyingToLink(status, replyingTo)}**\n*${message}*`);
  }
  const author = escapeMarkdown(`${parent.author.name ?? ''} (@${parent.author.screen_name})`);
  const { translation } = parent;
  return nestedPostBlock(
    `↩ ${markdownLink(author, parent.url)}`,
    {
      ...parent,
      text: shortenReplyParent(parent.text),
      translation: translation && {
        ...translation,
        text: shortenReplyParent(translation.text)
      }
    },
    maxLength
  );
};

const pollBlock = (poll: APIPoll): string => {
  const choices = poll.choices.map(choice => {
    const bar = '█'.repeat(Math.round((choice.percentage / 100) * POLL_BAR_LENGTH));
    return `${bar}\n**${escapeMarkdown(choice.label)}** · ${choice.percentage}%`;
  });
  const footer = i18next.t('pollVotes', {
    voteCount: poll.total_votes,
    timeLeft: poll.time_left_en ?? ''
  });
  return `${choices.join('\n')}\n-# ${escapeMarkdown(footer.replace(/\n/g, ' '))}`;
};

const communityNoteBlock = (status: APITwitterStatus): string | null => {
  const noteText = status.community_note?.text?.trim();
  if (!noteText) {
    return null;
  }
  const note = formatTextMarkdownWithin(
    noteText,
    DataProvider.Twitter,
    COMMUNITY_NOTE_MAX_LENGTH
  ).markdown;
  return `-# ⚠️ ${escapeMarkdown(i18next.t('ivCommunityNoteHeader'))}\n${markdownBlockquote(note)}`;
};

/* Custom emojis for engagement counts (views has no custom emoji yet) */
const ENGAGEMENT_EMOJI = {
  replies: '<:Replies:1554338278545825812>',
  reposts: '<:Reposts:1554354865013260411>',
  likes: '<:Likes:1554338262116737044>',
  views: '<:Views:1554338751231168522>'
};

const engagementText = (status: APIStatus): string | null => {
  const views = (status as APITwitterStatus).views ?? 0;
  const counts: [string, number][] = [
    [ENGAGEMENT_EMOJI.replies, status.replies],
    [ENGAGEMENT_EMOJI.reposts, status.reposts],
    [ENGAGEMENT_EMOJI.likes, status.likes],
    [ENGAGEMENT_EMOJI.views, views]
  ];
  const parts = counts
    .filter(([, count]) => count > 0)
    .map(([emoji, count]) => `${emoji} ${formatNumber(count)}`);
  return parts.length > 0 ? `${parts.join('    ')}` : null;
};

/** `<:Name:id>` for the branding's emoji. Discord only needs the ID to match, so any valid name works. */
const brandingEmoji = (branding: Branding): string => {
  if (!branding.emojiId || !/^\d{17,20}$/.test(branding.emojiId)) {
    return '';
  }
  const name = branding.name.replace(/\W/g, '').slice(0, 32);
  return `<:${name.length >= 2 ? name : 'branding'}:${branding.emojiId}> `;
};

/** Engagement and branding/date, as separate Text Displays so Discord spaces them apart */
const footerTexts = (status: APIStatus, branding: Branding): string[] => {
  const texts: string[] = [];
  const engagement = engagementText(status);
  if (engagement) {
    texts.push(`-# ${engagement}`);
  }
  const timestamp = Math.floor(status.created_timestamp);
  const brandingText = `${brandingEmoji(branding)}**${escapeMarkdown(branding.name)}**`;
  texts.push(timestamp > 0 ? `-# ${brandingText} · <t:${timestamp}:f>` : `-# ${brandingText}`);
  return texts;
};

const parseColor = (color: string | undefined): number | undefined => {
  const match = color?.match(/^#?([0-9a-f]{6})$/i);
  return match ? parseInt(match[1], 16) : undefined;
};

const componentCount = (components: ContainerChild[]): number =>
  components.reduce(
    (count, component) =>
      count + 1 + (component.type === ComponentType.Section ? component.components.length + 1 : 0),
    1
  );

const withoutAltText = (component: ContainerChild): ContainerChild =>
  component.type === ComponentType.MediaGallery
    ? { ...component, items: component.items.map(item => ({ ...item, description: undefined })) }
    : component;

interface ComponentEmbedOptions {
  context: Context;
  status: APIStatus;
  /** Permalink of the post on its platform (respects the `horizon` flag) */
  publicUrl: string;
  flags: InputFlags;
  mediaNumber?: number;
  /** The post a reply answers. Null when the post isn't a reply or its parent isn't loaded. */
  replyParent: APIStatus | APIStatusTombstone | null;
}

/** How much of the variable parts to include, so the payload can be fitted to Discord's limit */
interface ComponentEmbedSize {
  /** Set to show both originals of a translated reply together. Null shows each below its translation. */
  groupedReply: ReturnType<typeof translatedReply>;
  /** The post's text, or only its original in a grouped reply, where the translation is always whole */
  bodyLength: number;
  nestedPostLength: number;
  altText: boolean;
}

/** The text of the post and of the posts shown with it */
const postTexts = (
  { status, replyParent }: ComponentEmbedOptions,
  { groupedReply, bodyLength, nestedPostLength }: Omit<ComponentEmbedSize, 'altText'>
) => {
  /* The parent's original is part of the grouped body. Only originals are shortened there. */
  const shownParent = groupedReply
    ? { ...groupedReply.parent, text: groupedReply.parentTranslation.text, translation: undefined }
    : replyParent;
  return {
    parent:
      status.replying_to && shownParent
        ? replyParentBlock(
            status,
            status.replying_to,
            shownParent,
            groupedReply ? Infinity : nestedPostLength
          )
        : null,
    body: groupedReply
      ? {
          markdown: groupedReplyBody(status, groupedReply, bodyLength, nestedPostLength),
          articleMedia: []
        }
      : postBody(status, bodyLength),
    quote: status.quote ? quoteBlock(status.quote, nestedPostLength) : null
  };
};

/**
 * Lays out a component embed. From top to bottom:
 * author (avatar when the post has no media), reply parent, article title & cover, text, poll,
 * media, quote, community note, then engagement and a link back to the post.
 */
const layOutComponentEmbed = (
  options: ComponentEmbedOptions,
  size: ComponentEmbedSize
): ComponentEmbedPayload => {
  const { context, status, publicUrl, flags, mediaNumber } = options;
  const branding = getBranding(context);
  const twitterStatus = status as APITwitterStatus;
  const article = postArticle(status);
  const { parent, body, quote } = postTexts(options, size);
  const includeMedia = !flags.textOnly;

  const header = authorHeader(status, parent !== null);
  const footer = footerTexts(status, branding);
  const poll = status.poll ? pollBlock(status.poll) : null;
  const note = status.provider === DataProvider.Twitter ? communityNoteBlock(twitterStatus) : null;

  const components: ContainerChild[] = [];

  /* Media is resolved first so the author header can show the avatar only when nothing else will */
  let mediaGallery: MediaGalleryComponent | null = null;
  let articleTitle: string | null = null;
  let articleCover: MediaGalleryComponent | null = null;
  let mediaRoom = MAX_GALLERY_ITEMS;

  if (article) {
    articleTitle = `## ${escapeMarkdown(article.title)}`;
    const coverItem =
      /* X sends an empty object for an article without a cover */
      includeMedia && article.cover_media?.media_info
        ? articleMediaItem(article.cover_media)
        : null;
    articleCover = gallery(coverItem ? [coverItem] : [], 1);
    mediaRoom -= articleCover ? 1 : 0;

    if (includeMedia) {
      mediaGallery = gallery(
        body.articleMedia
          .filter(media => media.media_id !== article.cover_media?.media_id)
          .map(articleMediaItem)
          .filter((item): item is MediaGalleryItem => item !== null),
        mediaRoom
      );
    }
  } else if (includeMedia) {
    mediaGallery = gallery(statusMediaItems(context, status, flags, mediaNumber), mediaRoom);
  }

  const postHasMedia = !!(articleCover || mediaGallery);

  components.push(
    !postHasMedia && isUsableMediaUrl(status.author.avatar_url)
      ? {
          type: ComponentType.Section,
          components: [textDisplay(header)],
          accessory: { type: ComponentType.Thumbnail, media: { url: status.author.avatar_url } }
        }
      : textDisplay(header)
  );

  if (parent) {
    components.push(textDisplay(parent));
  }

  if (articleTitle) {
    components.push(textDisplay(articleTitle));
  }
  if (articleCover) {
    components.push(articleCover);
  }
  if (body.markdown.trim()) {
    components.push(textDisplay(body.markdown));
  }

  if (poll) {
    components.push(textDisplay(poll));
  }

  if (mediaGallery) {
    components.push(mediaGallery);
  }

  if (quote && status.quote) {
    components.push(textDisplay(quote));
    /* Like the regular embed, a quote's media is shown when the post itself has none */
    if (includeMedia && !mediaGallery && !isTombstone(status.quote)) {
      const quoteGallery = gallery(
        statusMediaItems(context, status.quote, flags, mediaNumber),
        mediaRoom
      );
      if (quoteGallery) {
        components.push(quoteGallery);
      }
    }
  }

  if (note) {
    components.push(textDisplay(note));
  }

  components.push({ type: ComponentType.Separator, divider: true, spacing: 1 });

  const platform = getPlatformName(status.provider, flags);
  if (platform && publicUrl) {
    components.push({
      type: ComponentType.Section,
      components: footer.map(textDisplay),
      accessory: {
        type: ComponentType.Button,
        style: BUTTON_STYLE_LINK,
        url: publicUrl,
        label: truncateWithEllipsis(
          i18next.t('viewOnPlatform', { platform }),
          MAX_BUTTON_LABEL_LENGTH
        )
      }
    });
  } else {
    components.push(...footer.map(textDisplay));
  }

  return {
    component: {
      type: ComponentType.Container,
      accent_color: parseColor(branding.color),
      components: size.altText ? components : components.map(withoutAltText)
    }
  };
};

/** The payload as it's sent. Escapes anything that could close the script early. */
const componentEmbedJson = (payload: ComponentEmbedPayload): string =>
  JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const fitsDiscordLimits = (payload: ComponentEmbedPayload): boolean =>
  componentCount(payload.component.components) <= MAX_COMPONENTS &&
  new TextEncoder().encode(componentEmbedJson(payload)).length <= MAX_PAYLOAD_BYTES;

/**
 * The longest text that fits, or null when even `minLength` doesn't. Text is limited in characters
 * but Discord counts bytes, and how many a character takes depends on the script and on escaping,
 * so this searches for the limit.
 */
const longestFit = (
  build: (maxLength: number) => ComponentEmbedPayload,
  minLength: number
): { maxLength: number; payload: ComponentEmbedPayload } | null => {
  /* Every character takes at least a byte, so no longer text can fit */
  const whole = build(MAX_PAYLOAD_BYTES);
  if (fitsDiscordLimits(whole)) {
    return { maxLength: MAX_PAYLOAD_BYTES, payload: whole };
  }
  let best = { maxLength: minLength, payload: build(minLength) };
  if (!fitsDiscordLimits(best.payload)) {
    return null;
  }
  let tooLong = MAX_PAYLOAD_BYTES;
  /* Cutting text costs CPU time, so stop within a few characters of the exact limit */
  while (tooLong - best.maxLength > 8) {
    const maxLength = Math.floor((best.maxLength + tooLong) / 2);
    const payload = build(maxLength);
    if (fitsDiscordLimits(payload)) {
      best = { maxLength, payload };
    } else {
      tooLong = maxLength;
    }
  }
  return best;
};

/** How much of the posts' text a reader sees, counted like Discord counts the activity embed's */
const visibleBytes = (
  options: ComponentEmbedOptions,
  size: Omit<ComponentEmbedSize, 'altText'>
): number => {
  const { parent, body, quote } = postTexts(options, size);
  const text = [parent, body.markdown, quote].filter(part => part !== null).join('\n');
  return new TextEncoder().encode(visibleMarkdown(text)).length;
};

/** The component embed with the most text in this layout, or null when it doesn't fit Discord's limits
    or would show less text than the activity embed */
const fitComponentEmbed = (
  options: ComponentEmbedOptions,
  groupedReply: ComponentEmbedSize['groupedReply']
): ComponentEmbedPayload | null => {
  const bodyLength = longestFit(
    bodyLength =>
      layOutComponentEmbed(options, {
        groupedReply,
        bodyLength,
        nestedPostLength: NESTED_POST_MIN_LENGTH,
        altText: false
      }),
    BODY_MIN_LENGTH
  )?.maxLength;
  if (bodyLength === undefined) {
    return null;
  }
  const requiredBytes = Math.min(
    ACTIVITY_MAX_BYTES,
    visibleBytes(options, { groupedReply, bodyLength: Infinity, nestedPostLength: Infinity })
  );

  for (const altText of [true, false]) {
    const fit = longestFit(
      nestedPostLength =>
        layOutComponentEmbed(options, { groupedReply, bodyLength, nestedPostLength, altText }),
      NESTED_POST_MIN_LENGTH
    );
    if (
      fit &&
      visibleBytes(options, { groupedReply, bodyLength, nestedPostLength: fit.maxLength }) >=
        requiredBytes
    ) {
      return fit.payload;
    }
  }
  return null;
};

/**
 * Builds a component embed that fits Discord's limits, and throws when that isn't possible or would
 * show less text than the activity embed.
 * The post comes first, then its media's alt text, then more of the quote and reply parent.
 * Expects i18next to already be initialized for the embed's language.
 */
export const buildComponentEmbed = (options: ComponentEmbedOptions): ComponentEmbedPayload => {
  const { status, replyParent } = options;
  /* An article's own text isn't translated */
  const groupedReply = postArticle(status) ? null : translatedReply(status, replyParent);
  const payload =
    (groupedReply && fitComponentEmbed(options, groupedReply)) ?? fitComponentEmbed(options, null);
  if (!payload) {
    throw new Error('Component embed has too little room for the post');
  }
  return payload;
};

/** Inline `<script>` tag for the page head. */
export const renderComponentEmbed = (payload: ComponentEmbedPayload): string =>
  `<script id="discord:component-embed" type="application/json">${componentEmbedJson(payload)}</script>`;
