import { createRelayFetch } from '../../relay/proxy-relay.js';
import { convertFormatToVariant, processMedia } from '../../helpers/media.js';
import { APIPhotoSchema, APIVideoSchema, SocialThreadSchema } from '../../types/api-schemas.js';
import type {
  APIPhoto,
  APITombstoneReason,
  APITwitterStatus,
  APIVideo
} from '../../types/api-schemas.js';
import type { SocialThread } from '../../types/api-status.js';
import type { TwitterBuildHost } from './build-host.js';
import { tombstoneMessageForReason } from '../../helpers/tombstone.js';
import { buildTwitterMosaic, isShownAsPhoto, selectTwitterEmbedCard } from './processor.js';

/**
 * Marks requests this worker sends to a relay. A relay that is itself configured to relay (two
 * guest-only instances pointing at each other, or a relay root pointing back at this worker) must
 * not relay a request carrying it, or the lookup would bounce back and forth.
 */
export const TWITTER_RELAY_HEADER = 'X-FxEmbed-Relay';

// The first lookup keeps its own limit. Recovery can use any time it saved.
const RELAY_TIMEOUT_MS = 3500;
const RELAY_WITH_RECOVERY_TIMEOUT_MS = 5000;
// Give fast lookups a chance to finish without sending a second request to the relay.
const THREAD_HEDGE_DELAY_MS = 1000;

/**
 * Fetches a post from another FxEmbed host's `/2` API. Used when the guest API only answers with a
 * tombstone (X hides posts marked sensitive from logged-out users), and the relay host has accounts
 * that can see it. Answers `null` when the relay has no usable post, so the caller keeps its own
 * tombstone. `shownId` is the post the relay must answer with: `id` itself, or for a repost the
 * original post, which is what FxEmbed shows for it.
 */
export const fetchRelayedTwitterThread = async (
  relayApiRoot: string,
  userAgent: string,
  id: string,
  shownId: string,
  lookup: 'status' | 'hedged-status' | 'thread',
  language: string | undefined
): Promise<SocialThread | null> => {
  const relayFetch = createRelayFetch({ baseUrl: relayApiRoot, userAgent });
  const query = language ? `?lang=${encodeURIComponent(language)}` : '';
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const cancelRecovery = lookup === 'hedged-status' ? new AbortController() : null;
  const request = async (endpoint: 'status' | 'thread', timeoutMs: number) => {
    const path = `/2/${endpoint}/${id}`;
    const context = `${relayApiRoot}${path}`;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await relayFetch(`${path}${query}`, {
        headers: { [TWITTER_RELAY_HEADER]: '1' },
        signal:
          endpoint === 'thread' && cancelRecovery
            ? AbortSignal.any([timeout, cancelRecovery.signal])
            : timeout
      });
      const { status } = response;
      const body: unknown =
        status === 200 ? await response.json() : await response.json().catch(() => null);
      if (cancelRecovery?.signal.aborted) return null;
      if (status === 200) return { context, body, status };
      /* 401 and 404 in the API's post envelope are its answers for a protected or missing post.
         Anything else means the relay itself isn't working for this instance (blocked, rate
         limited, failing, or not an FxEmbed `/2` API at all, whose unknown routes answer 404
         without a `status` field), which would otherwise look like every hidden post just being
         unavailable. */
      if (
        (status === 401 || status === 404) &&
        isObject(body) &&
        'status' in body &&
        body.code === status
      ) {
        console.log(`Relay answered ${status} for ${context}`);
        return { context, body, status };
      }
      console.error(`Relay failed with ${status} for ${context}`);
    } catch (error) {
      // The status lookup settled without needing the speculative thread.
      if (cancelRecovery?.signal.aborted) return null;
      console.error(`Relay request failed for ${context}`, error);
    }
    return null;
  };

  const deadline = performance.now() + RELAY_WITH_RECOVERY_TIMEOUT_MS;
  // The timer and an early 404 share one request, even if the thread finishes first.
  let recovery: ReturnType<typeof request> | undefined;
  const startRecovery = () => {
    if (recovery) return recovery;
    // AbortSignal.timeout takes whole milliseconds. Round down to stay within the deadline.
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return null;
    recovery = request('thread', remaining);
    return recovery;
  };
  const timer = cancelRecovery ? setTimeout(startRecovery, THREAD_HEDGE_DELAY_MS) : undefined;
  let answer: Awaited<ReturnType<typeof request>>;
  try {
    answer = await request(lookup === 'thread' ? 'thread' : 'status', RELAY_TIMEOUT_MS);
    if (lookup !== 'thread' && answer?.status === 404) {
      // The thread can see a post during a transient miss. Even if it finished first,
      // never use it in place of a deletion or an access restriction.
      const missing = SocialThreadSchema.safeParse(answer.body).data?.status;
      if (
        missing?.type === 'tombstone' &&
        missing.provider === 'twitter' &&
        missing.reason === 'unavailable' &&
        (missing.id === id || missing.id === shownId)
      ) {
        answer = await startRecovery();
        // Only the focal post is returned. Discard the other rows before validation so an
        // unreadable neighbor cannot prevent recovery of a valid post.
        if (isObject(answer?.body) && Array.isArray(answer.body.thread)) {
          answer.body.thread = null;
        }
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    cancelRecovery?.abort();
  }
  if (answer?.status !== 200) return null;
  const { context } = answer;

  /* FxEmbed leaves out `possibly_sensitive` and `source` when X does (a post that isn't sensitive,
     or one with no named client), although the API schema lists both. Fill them in with what their
     absence means so the payload can be checked against that schema. It also sends an article
     without a cover image with an empty `cover_media`, which the schema rejects; the renderers
     treat a missing cover as none, so it is left out. */
  const fillOmittedFields = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(fillOmittedFields);
    if (!isObject(value)) return value;
    const filled = Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, fillOmittedFields(field)])
    );
    if (filled.type === 'status' && filled.provider === 'twitter') {
      filled.possibly_sensitive ??= false;
      filled.source ??= null;
      const article = filled.article;
      if (
        isObject(article) &&
        isObject(article.cover_media) &&
        Object.keys(article.cover_media).length === 0
      ) {
        delete article.cover_media;
      }
    }
    return filled;
  };
  const body = fillOmittedFields(answer.body);

  // The relay is another service, so its payload is checked against the API schema before use.
  const parsed = SocialThreadSchema.safeParse(body);
  if (!parsed.success) {
    console.error(
      `Relay answered a payload that does not match the API schema for ${context}`,
      JSON.stringify(parsed.error.issues)
    );
    return null;
  }
  const { code, status, author } = parsed.data;
  /* The schema types dates as plain strings and lets media entries outside the known shapes carry
     anything, but the renderers parse every date (`toISOString` throws on an invalid one) and read
     every media item as a photo or video. So each relayed post, its quote and the thread are
     checked for those too, as sent: the parsed copy drops what a loose schema entry doesn't list,
     but the merge below brings it back. FxEmbed sends an empty join date when X has none, which
     the renderers handle. */
  const isDate = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
  const isJoinDate = (value: unknown) => value === '' || isDate(value);
  /* The schema takes posts from every provider, but an X thread holds only X posts and
     tombstones, and only X posts get the checks and media handling below. */
  const twitterStatuses: APITwitterStatus[] = [];
  let hasOtherProviders = false;
  const collect = (item: unknown) => {
    if (item === undefined || item === null) return;
    const twitterStatus = item as APITwitterStatus;
    if (twitterStatus.provider !== 'twitter') {
      hasOtherProviders = true;
      return;
    }
    if (twitterStatus.type !== 'status') return;
    twitterStatuses.push(twitterStatus);
    collect(twitterStatus.quote);
  };
  const sent = body as { status?: unknown; thread?: unknown };
  collect(sent.status);
  if (Array.isArray(sent.thread)) sent.thread.forEach(collect);
  /* The schema's `all` list also takes loose entries, which the renderers would read as photos or
     videos without the fields those need, so every media item must have the exact shape the
     processor gives it. */
  const isProcessorMedia = (item: { type: string }) => {
    // A GIF transcoded here becomes a photo carrying this alt text, which the video shape ignores.
    const { altText } = item as { altText?: unknown };
    if (altText !== undefined && typeof altText !== 'string') return false;
    if (isShownAsPhoto(item)) return APIPhotoSchema.safeParse(item).success;
    if (item.type === 'video' || item.type === 'gif') {
      /* A blank video or rendition link could still be picked, leaving a player with nothing to
         play, and a video this client can't play shows its thumbnail instead, so it needs one. */
      const { formats, thumbnail_url } = item as {
        formats?: { url?: unknown }[];
        thumbnail_url?: unknown;
      };
      return (
        APIVideoSchema.safeParse(item).success &&
        (item as { url?: unknown }).url !== '' &&
        (formats ?? []).every(format => format.url !== '') &&
        typeof thumbnail_url === 'string' &&
        thumbnail_url !== ''
      );
    }
    return false;
  };
  // The renderers format numbers and dates for the post's language, which throws on a bad tag.
  const isLanguageTag = (value: unknown) => {
    if (value === null || value === undefined) return true;
    try {
      Intl.getCanonicalLocales(value as string);
      return true;
    } catch {
      return false;
    }
  };
  const isUsableStatus = (twitterStatus: APITwitterStatus) =>
    /^\d+$/.test(twitterStatus.id) &&
    isLanguageTag(twitterStatus.lang) &&
    isDate(twitterStatus.created_at) &&
    isJoinDate(twitterStatus.author.joined) &&
    [
      ...(twitterStatus.media?.all ?? []),
      ...(twitterStatus.media?.photos ?? []),
      ...(twitterStatus.media?.videos ?? [])
    ].every(isProcessorMedia) &&
    // The poll renderer draws a bar `percentage` long, which throws when it's negative.
    (twitterStatus.poll?.choices ?? []).every(
      choice => choice.percentage >= 0 && choice.percentage <= 100
    );
  /* What X sends is safe to put into embed HTML as is: its links are http(s) URLs, its handles
     are word characters, media formats are MIME types, and link facets hold no markup. The
     renderers rely on that rather than escaping every attribute, and a relayed payload reaches the
     same places, so it must hold to the same. */
  const isSafeUrl = (value: string) => {
    if (value === '') return true;
    // A `'` is allowed: X leaves it unencoded in links, and the renderers quote attributes with `"`.
    if (/["<>\s\\]/.test(value)) return false;
    try {
      const { protocol } = new URL(value);
      return protocol === 'https:' || protocol === 'http:';
    } catch {
      return false;
    }
  };
  const hasNoMarkup = (value: unknown) => typeof value !== 'string' || !/["<>]/.test(value);
  const isSafeValue = (value: unknown, key: string): boolean => {
    if (Array.isArray(value)) return value.every(item => isSafeValue(item, key));
    if (isObject(value)) {
      // An article video's renditions, which the renderers read as a list of links.
      if (
        'variants' in value &&
        !(
          Array.isArray(value.variants) &&
          value.variants.every(
            variant => isObject(variant) && typeof variant.url === 'string' && variant.url !== ''
          )
        )
      ) {
        return false;
      }
      /* An article block's link spans. Their text goes into each link (as the whole destination
         for a URL span, which may lack a scheme but must not name one other than http(s)), and
         their positions cut up the block's text. */
      if (key === 'data') {
        const isSpan = (span: unknown) =>
          isObject(span) &&
          typeof span.text === 'string' &&
          hasNoMarkup(span.text) &&
          typeof span.fromIndex === 'number' &&
          typeof span.toIndex === 'number';
        /* Browsers skip whitespace in a link's scheme and the HTML decodes entities, so a scheme-less
           link must start with a host name and hold no whitespace or control characters, or it
           could still turn into another scheme. */
        const isWebLink = (text: string) =>
          /^https?:\/\//i.test(text)
            ? isSafeUrl(text)
            : !/^[a-z][a-z\d+.-]*:/i.test(text) &&
              /^[a-z\d][a-z\d.-]*(?:[/?#]|$)/i.test(text) &&
              !/\s/.test(text) &&
              ![...text].some(char => char.charCodeAt(0) < 0x20);
        for (const kind of ['mentions', 'hashtags', 'cashtags', 'urls']) {
          const spans = value[kind];
          if (spans === undefined) continue;
          if (!Array.isArray(spans) || !spans.every(isSpan)) return false;
        }
        const urls = (value.urls ?? []) as { text: string }[];
        if (!urls.every(span => isWebLink(span.text))) return false;
      }
      // A text facet: its parts are written into links and their text without escaping.
      if (Array.isArray(value.indices) && typeof value.type === 'string') {
        const isSafeFacet =
          hasNoMarkup(value.original) &&
          hasNoMarkup(value.replacement) &&
          hasNoMarkup(value.display);
        if (!isSafeFacet) return false;
        if (value.type === 'url' && typeof value.replacement === 'string') {
          if (!isSafeUrl(value.replacement)) return false;
        }
      }
      return Object.entries(value).every(([name, field]) => isSafeValue(field, name));
    }
    if (typeof value !== 'string') return true;
    // `display_url` is the shortened text shown for a link, not a link, and is escaped as text.
    const isUrlKey =
      key === 'url' ||
      key.endsWith('_url_https') ||
      (key.endsWith('_url') && key !== 'display_url');
    if (isUrlKey) return isSafeUrl(value);
    if (key === 'screen_name') return /^\w+$/.test(value);
    if (key === 'format') return /^[\w.+-]+\/[\w.+-]+$/.test(value);
    // A post embedded in an article, linked by its id.
    if (key === 'tweetId') return /^\d+$/.test(value);
    return true;
  };
  if (
    code !== 200 ||
    status === null ||
    status.type !== 'status' ||
    status.provider !== 'twitter' ||
    status.id !== shownId ||
    hasOtherProviders ||
    !twitterStatuses.every(isUsableStatus) ||
    !isSafeValue(body, '') ||
    (author !== null && !isJoinDate(author.joined))
  ) {
    console.error(`Relay answered a different or unreadable post for ${context}`);
    return null;
  }
  /* The parsed copy carries the schema's defaults (such as an article's empty `blocks`), which the
     renderers rely on, but drops fields the schema doesn't list. Merge it over the payload as sent
     to keep both. */
  const withDefaults = (sent: unknown, checked: unknown): unknown => {
    if (Array.isArray(sent) && Array.isArray(checked)) {
      return checked.map((item, index) => withDefaults(sent[index], item));
    }
    if (isObject(sent) && isObject(checked)) {
      const merged: Record<string, unknown> = { ...sent };
      for (const [key, value] of Object.entries(checked)) {
        merged[key] = withDefaults(sent[key], value);
      }
      return merged;
    }
    return checked;
  };
  const relayed = withDefaults(body, parsed.data) as SocialThread;
  /* X's own tombstone messages are fixed texts, which the renderers show as they are. A relayed
     one could say anything, so it is replaced by this instance's text for the same reason. */
  const replaceTombstoneMessages = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(replaceTombstoneMessages);
    } else if (isObject(value)) {
      if (value.type === 'tombstone' && value.provider === 'twitter') {
        value.message = tombstoneMessageForReason(value.reason as APITombstoneReason);
      }
      Object.values(value).forEach(replaceTombstoneMessages);
    }
  };
  replaceTombstoneMessages(relayed);
  return relayed;
};

/**
 * Redoes the media choices the relay made for its own request rather than this request's client:
 * each video and GIF goes through the processor's own media handling again (format choice, with
 * Telegram's size limit, and GIF transcoding), is listed as a photo or video the way the processor
 * lists it, and mosaics follow the processor's rules on this instance's mosaic domains. A GIF the
 * relay already transcoded no longer carries its formats, so it stays as is.
 */
export const localizeRelayedMedia = async (
  thread: SocialThread,
  host: TwitterBuildHost
): Promise<SocialThread> => {
  const localizeMedia = (item: unknown): unknown => {
    const video = item as Partial<APIVideo> & { altText?: string };
    /* Without formats there is nothing to pick (a live broadcast carries only its stream URL), and
       the processor's media handling would blank the URL. */
    if (
      (video.type !== 'video' && video.type !== 'gif') ||
      !Array.isArray(video.formats) ||
      video.formats.length === 0 ||
      typeof video.duration !== 'number'
    ) {
      return item;
    }
    const local = processMedia(host, {
      type: video.type === 'gif' ? 'animated_gif' : 'video',
      id_str: video.id ?? '',
      media_url_https: video.thumbnail_url ?? '',
      original_info: { width: video.width, height: video.height },
      ext_alt_text: video.altText,
      video_info: {
        duration_millis: video.duration * 1000,
        variants: video.formats.map(convertFormatToVariant)
      }
    } as unknown as TweetMedia);
    if (local === null) return item;
    /* The relay's formats and publisher are kept: the formats as sent (going through X's variant
       shape and back loses details), and the publisher because the processor reads it from X's
       response, which isn't here. A transcoded GIF has neither, like the processor's. */
    return 'formats' in local
      ? { ...video, ...local, formats: video.formats, publisher: video.publisher ?? null }
      : local;
  };
  const localizeStatus = async (status: unknown, inThread: boolean) => {
    const twitterStatus = status as APITwitterStatus | null | undefined;
    if (twitterStatus?.type !== 'status' || twitterStatus.provider !== 'twitter') return;
    // The quote first, since a post without media of its own takes the quote's card.
    await localizeStatus(twitterStatus.quote, inThread);
    const media = twitterStatus.media;
    const all = (media.all ?? []).map(localizeMedia) as NonNullable<typeof media.all>;
    // A post without media has no `all` list, as the processor leaves it.
    if (media.all) media.all = all;
    /* `photos` and `videos` are rebuilt from `all`, which the processor puts every item in (a live
       broadcast too), since a video can turn into a photo here (a GIF this request transcodes, or
       one with no rendition this client can play), and the renderers find an item's position in
       `all` by identity, which the separate objects in the relayed JSON don't share. Like the
       processor, an empty list is left out, as the renderers take a present list to have an item. */
    const photos = all.filter(isShownAsPhoto) as APIPhoto[];
    const videos = all.filter(
      item => (item.type === 'video' || item.type === 'gif') && !isShownAsPhoto(item)
    ) as APIVideo[];
    if (photos.length > 0) {
      media.photos = photos;
    } else {
      delete media.photos;
    }
    if (videos.length > 0) {
      media.videos = videos;
    } else {
      delete media.videos;
    }
    /* The processor gives the large image card and the mosaic only for the post's own photos, not
       for a link card's images; each of the post's own media items has a `media` facet. */
    const ownMediaIds = new Set(
      twitterStatus.raw_text.facets.filter(facet => facet.type === 'media').map(facet => facet.id)
    );
    const ownPhotos = photos.filter(photo => photo.id !== undefined && ownMediaIds.has(photo.id));
    /* The relay's own card isn't kept, since it may have been a player for a video that became a
       photo here. */
    twitterStatus.embed_card = selectTwitterEmbedCard(twitterStatus, ownPhotos.length);
    // Like the processor, posts inside a thread get no mosaic.
    const mosaic = inThread ? null : await buildTwitterMosaic(ownPhotos, twitterStatus.id);
    if (mosaic) {
      media.mosaic = mosaic;
    } else {
      delete media.mosaic;
    }
  };
  await localizeStatus(thread.status, false);
  /* The processor puts the very same object in the thread for the post itself, so that entry keeps
     its mosaic; the relayed JSON has a separate copy, which is swapped for the localized post. */
  const focal = thread.status as APITwitterStatus | null;
  const items = thread.thread ?? [];
  for (const [index, item] of items.entries()) {
    if (focal !== null && item.type === 'status' && (item as APITwitterStatus).id === focal.id) {
      items[index] = focal;
    } else {
      await localizeStatus(item, true);
    }
  }
  return thread;
};
