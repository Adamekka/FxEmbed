import type { Context, MiddlewareHandler } from 'hono';

const discordDeadlines = new WeakMap<Context, number>();
// The same bot can call a JSON API, where the preview middleware never runs.
export const hasDiscordPreviewDeadline = (c: Context) => discordDeadlines.has(c);
const REQUEST_LIMIT_MS = 8500;
// Discord allows 10s for both requests. Leave time for the network and rendering.
const PREVIEW_LIMIT_MS = 9500;

// Discord also requests classic previews under a Firefox 92 user agent.
export const isDiscordPreview = (userAgent: string) =>
  userAgent.includes('Discordbot') || userAgent.includes('Firefox/92');

/* The embed routers run before any lookups, including those for quotes and parents,
   and are separate from the JSON APIs that can translate whole threads. */
export const limitDiscordPreview: MiddlewareHandler = (c, next) => {
  if (isDiscordPreview(c.req.header('User-Agent') ?? '')) {
    discordDeadlines.set(c, Date.now() + REQUEST_LIMIT_MS);
  }
  return next();
};

/* Discord fetches the activity in a separate request. Pass a duration so the link
   still works on retries and on another server. Keep fast previews' URLs unchanged. */
export const activityBudget = (c: Context) => {
  const end = discordDeadlines.get(c);
  if (end === undefined) return {};
  const elapsed = Date.now() - (end - REQUEST_LIMIT_MS);
  const remaining = Math.max(0, PREVIEW_LIMIT_MS - elapsed);
  return remaining < REQUEST_LIMIT_MS ? { b: remaining } : {};
};

export const applyActivityBudget = (c: Context, budget: unknown) => {
  const end = discordDeadlines.get(c);
  // Old links have no budget. A supplied value can only shorten the request.
  if (end !== undefined && typeof budget === 'number' && Number.isSafeInteger(budget)) {
    discordDeadlines.set(
      c,
      end - REQUEST_LIMIT_MS + Math.min(REQUEST_LIMIT_MS, Math.max(0, budget))
    );
  }
};

export const previewTimeLeft = (c: Context, phase: 'translation' | 'parent') => {
  const end = discordDeadlines.get(c);
  // Outside Discord only the individual operation's time limit applies.
  if (end === undefined) return Infinity;
  // Let a loaded parent finish building in its original language before its lookup times out.
  const reserve = phase === 'translation' ? 250 : 0;
  return Math.max(0, end - Date.now() - reserve);
};

/* AI.run and the full parent lookup don't take abort signals. Stop waiting for the
   optional result in time to send the post, even when the underlying call stalls. */
export const waitForPreviewData = async <T>(
  phase: string,
  timeout: number,
  start: () => Promise<T>
): Promise<T | null> => {
  if (timeout === Infinity) return start();
  if (timeout === 0) {
    console.warn(`Skipping ${phase} because the Discord preview deadline has elapsed`);
    return null;
  }
  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(() => {
    console.warn(`${phase} took longer than ${timeout}ms`);
    deadline.resolve(null);
  }, timeout);
  try {
    return await Promise.race([start(), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
};
