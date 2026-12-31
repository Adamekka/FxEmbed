import type { Context } from 'hono';
import { constructTwitterThread } from '@fxembed/atmosphere/providers/twitter/conversation';
import { previewTimeLeft, waitForPreviewData } from '../../helpers/previewDeadline';
import type { APIStatusTombstone } from '../../realms/api/schemas';
import type { APIStatus } from '../../types/apiStatus';
import type { twitterBuildHostFromContext } from './build-host-adapter';

/** The post a reply answers. Null when it couldn't be loaded in time for a Discord preview. */
export const loadTwitterReplyParent = async (
  c: Context,
  host: Awaited<ReturnType<typeof twitterBuildHostFromContext>>,
  id: string,
  language: string | undefined
): Promise<APIStatus | APIStatusTombstone | null> => {
  try {
    /* Bound the whole lookup, including X retries and any translation. If it runs
       out of time, the existing author link still gives the reply context. */
    const parentThread = await waitForPreviewData(
      'Reply parent lookup',
      previewTimeLeft(c, 'parent'),
      () =>
        constructTwitterThread(
          id,
          false,
          /* Nobody asked for the parent itself, so it stays out of request analytics */
          { ...host, analyticsEngine: undefined, omitQuotes: true },
          language,
          false
        )
    );
    return (parentThread?.status as APIStatus | APIStatusTombstone | null) ?? null;
  } catch (error) {
    /* The parent only adds context, so the reply still embeds without it */
    console.error('Reply parent lookup failed', error);
    return null;
  }
};
