import type { TwitterBuildHost } from '@fxembed/atmosphere/providers/twitter/build-host';
import { isParamTruthy } from '@fxembed/atmosphere/helpers';
import { TWITTER_RELAY_HEADER } from '@fxembed/atmosphere/providers/twitter/relay';
import type { Context } from 'hono';
import i18next from 'i18next';
import { experimentCheck, Experiment } from '../../experiments';
import { shouldTranscodeGifWithReachableTranscoder } from '../../helpers/giftranscode';
import { hasDiscordPreviewDeadline } from '../../helpers/previewDeadline';
import { withLocalizedTombstoneMessage } from '../../helpers/tombstone';
import { translateStatus } from '../../helpers/translate';
import { translateStatusAI } from '../../helpers/translateAI';

/** Maps Hono request context into {@link TwitterBuildHost} for `@fxembed/atmosphere` Twitter processors.
    `translation` says whether a target language came from the user or from the embed's automatic
    English. */
export async function twitterBuildHostFromContext(
  c: Context,
  translation: 'requested' | 'automatic' = 'requested'
): Promise<TwitterBuildHost> {
  /* Resolved here because media processing asks synchronously, and this is the one place every
     Twitter build passes through before it does. */
  const transcodeGifs = await shouldTranscodeGifWithReachableTranscoder(c);
  return {
    credentialKey: c.env?.CREDENTIAL_KEY,
    aiEnabled: Boolean(c.env?.AI),
    automaticTranslation: translation === 'automatic',
    hedgeStatusRelay: hasDiscordPreviewDeadline(c),
    twitterProxy: c.env?.TwitterProxy,
    analyticsEngine: c.env?.AnalyticsEngine,
    exceptionWebhookUrl: c.env?.EXCEPTION_DISCORD_WEBHOOK,
    waitUntil: p => c.executionCtx?.waitUntil(p),
    request: {
      url: c.req.url,
      cf: c.req.raw?.cf,
      userAgent: c.req.header('User-Agent') ?? undefined,
      isRelayRequest: c.req.header(TWITTER_RELAY_HEADER) !== undefined
    },
    t: (key, options) => i18next.t(key, options as Record<string, unknown>),
    translatePolyglot: (status, lang) => translateStatus(status as never, lang, c),
    translateAI: (status, lang) => translateStatusAI(status as never, lang, c),
    shouldTranscodeGif: () => transcodeGifs,
    useWebpInsteadOfGifForKitchensink: () => {
      return (
        experimentCheck(Experiment.KITCHENSINK_GIF) &&
        (c.req.header('user-agent')?.includes('Discordbot') ?? false) &&
        !isParamTruthy(new URL(c.req.url).searchParams.get('gif') ?? undefined)
      );
    },
    broadcastStreamApi: experimentCheck(Experiment.BROADCAST_STREAM_API),
    tweetDetailApi: experimentCheck(Experiment.TWEET_DETAIL_API),
    withLocalizedTombstone: (t, language) => withLocalizedTombstoneMessage(t, language)
  };
}
