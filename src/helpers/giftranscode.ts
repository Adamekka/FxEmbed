import { Context } from 'hono';
import { Constants } from '../constants';
import { experimentCheck, Experiment } from '../experiments';

export const shouldTranscodeGif = (c: Context) => {
  return (
    experimentCheck(Experiment.TRANSCODE_GIFS, Constants.GIF_TRANSCODE_DOMAIN_LIST.length > 0) &&
    !c.req.header('user-agent')?.includes('TelegramBot') &&
    !Constants.OLD_EMBED_DOMAINS.includes(new URL(c.req.url).hostname) &&
    !Constants.API_HOST_LIST.includes(new URL(c.req.url).hostname) &&
    !Constants.BLUESKY_API_HOST_LIST.includes(new URL(c.req.url).hostname)
  );
};

/* The transcoders are third-party hosts we don't run, so a dead one would leave every GIF embed
   pointing at an error page. Checking once a minute per isolate keeps that cost off almost every
   request while still noticing an outage, and its end, quickly. */
const PROBE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 1_500;
/* Only settled answers are shared: a pending probe belongs to the request that started it, and
   Workers cancels that request's I/O when it ends, which would strand any other request awaiting it. */
const transcoders = new Map<
  string,
  {
    reachable: boolean;
    expires: number;
    /** Start order of the probe behind this answer */
    probe: number;
  }
>();
/* A counter rather than Date.now(): Workers only advances the clock across I/O, so concurrent
   requests often start their probes in the same millisecond. */
let probesStarted = 0;

type ProbeResult = { reachable: true } | { reachable: false; cause: unknown };

const probeGIFTranscoder = async (domain: string): Promise<ProbeResult> => {
  try {
    const response = await fetch(`https://${domain}/`, {
      method: 'HEAD',
      /* A redirect would hand the answer to some other host, such as a landing page */
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    /* FastGIF answers 404 for every path but its transcode route, so that is what a healthy one
       says here; anything else is an error page from it or from the proxy in front of it. */
    return response.status === 404
      ? { reachable: true }
      : { reachable: false, cause: `HTTP ${response.status}` };
  } catch (error) {
    return { reachable: false, cause: error };
  }
};

const isGIFTranscoderReachable = async (domain: string): Promise<boolean> => {
  const now = Date.now();
  const known = transcoders.get(domain);
  if (known && known.expires > now) {
    return known.reachable;
  }
  if (known) {
    /* Other requests keep the last answer while this one probes, so only one request per isolate
       waits on it; if this request dies mid-probe, the next window retries. */
    transcoders.set(domain, { ...known, expires: now + PROBE_TTL_MS });
  }
  const probe = ++probesStarted;
  const result = await probeGIFTranscoder(domain);
  /* Read again: on a cold isolate concurrent requests probe side by side, and the answer from the
     latest probe wins whichever finishes first. */
  const latest = transcoders.get(domain);
  if (latest && latest.probe > probe) {
    /* The newer answer can still veto this one: a host just seen down gets no GIFs from here */
    return result.reachable && latest.reachable;
  }
  /* Logged when the answer changes, not on every probe, so a long outage doesn't log every minute */
  if (!result.reachable && latest?.reachable !== false) {
    console.error(`GIF transcoder ${domain} is down, sending GIFs as MP4:`, result.cause);
  } else if (result.reachable && latest?.reachable === false) {
    console.log(`GIF transcoder ${domain} is reachable again`);
  }
  transcoders.set(domain, {
    reachable: result.reachable,
    expires: Date.now() + PROBE_TTL_MS,
    probe
  });
  return result.reachable;
};

/** Whether this request should transcode GIFs, which also needs the transcoders to be reachable.
    Every configured transcoder has to answer: each GIF is pinned to one of them by a hash, so a
    single dead host would still break the GIFs that hash to it. */
export const shouldTranscodeGifWithReachableTranscoder = async (c: Context): Promise<boolean> => {
  if (!shouldTranscodeGif(c)) {
    return false;
  }
  const reachable = await Promise.all(
    Constants.GIF_TRANSCODE_DOMAIN_LIST.map(isGIFTranscoderReachable)
  );
  return reachable.every(Boolean);
};
