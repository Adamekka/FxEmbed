/**
 * Parses `TWITTER_RELAY_API_ROOT` at startup. Empty disables the relay. Anything the relay can't
 * use, or this worker's own API (which would relay to itself), throws so the misconfiguration is
 * loud. Errors leave out the raw value, which may carry credentials.
 */
export const parseTwitterRelayApiRoot = (raw: string, apiHostList: string[]): string | null => {
  const root = raw.trim();
  if (root === '') return null;
  const fail = (problem: string): never => {
    throw new Error(`TWITTER_RELAY_API_ROOT ${problem}`);
  };
  let url: URL;
  try {
    url = new URL(root);
  } catch {
    return fail('is not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') fail('must be an http(s) URL');
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    fail(`must be an origin with no path, query or credentials, such as ${url.origin}`);
  }
  if (apiHostList.includes(url.hostname)) fail("must not be one of this worker's API hosts");
  return url.origin;
};
