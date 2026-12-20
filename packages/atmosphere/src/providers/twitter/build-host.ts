import type { APIStatusTombstone, APITwitterStatus } from '../../types/api-schemas.js';

export type TwitterPolyglotLikeTranslation = {
  translated_text?: string;
  source_lang?: string;
  provider?: string;
};

/**
 * Per-request dependencies for Twitter: i18n, optional AI/polyglot, CF bindings, request metadata.
 */
export type TwitterBuildHost = {
  credentialKey?: string;
  aiEnabled?: boolean;
  /** The target language came from the embed, not the user: translate only the focal post and its
      quote, with X's own translations or Workers AI but never Polyglot, and don't ask a relay to
      translate. */
  automaticTranslation: boolean;
  /** Start thread recovery early when a slow relay lookup could cost the client its preview. */
  hedgeStatusRelay: boolean;
  /** Reply previews show only the parent's own text. Fetching or translating its quote
      can exhaust the deadline before the parent itself gets translated. */
  omitQuotes?: boolean;
  t: (key: string, options?: { lng?: string; [k: string]: unknown }) => string;
  translatePolyglot?: (
    status: APITwitterStatus,
    targetLang: string
  ) => Promise<TwitterPolyglotLikeTranslation | null>;
  translateAI?: (
    status: APITwitterStatus,
    targetLang: string
  ) => Promise<TwitterPolyglotLikeTranslation | null>;
  /** Worker supplies i18n tombstone messages (see `src/helpers/tombstone.ts`). */
  withLocalizedTombstone?: (
    t: APIStatusTombstone,
    language: string | undefined
  ) => Promise<APIStatusTombstone>;
  twitterProxy?: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
  analyticsEngine?: { writeDataPoint: (data: unknown) => void };
  waitUntil?: (p: Promise<unknown> | unknown) => void;
  exceptionWebhookUrl?: string;
  request?: {
    url: string;
    userAgent?: string;
    cf?: unknown;
    /** Sent by another FxEmbed host's relay (see `TWITTER_RELAY_HEADER`). */
    isRelayRequest: boolean;
  };
  /**
   * Gif transcode gating, fixed when the host is built (the worker uses experiments, host lists and
   * whether its transcoders are reachable).
   */
  shouldTranscodeGif?: () => boolean;
  /**
   * KITCHENSINK_gif experiment + Discord bot + `gif` query param.
   */
  useWebpInsteadOfGifForKitchensink?: () => boolean;
  /**
   * Experiment.BROADCAST_STREAM_API — card broadcast enrichment.
   */
  broadcastStreamApi?: boolean;
  /** Experiment.TWEET_DETAIL_API — GraphQL TweetDetail path. */
  tweetDetailApi?: boolean;
};
