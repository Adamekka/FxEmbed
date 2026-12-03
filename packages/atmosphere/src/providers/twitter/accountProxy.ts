import { getTwitterProxyRuntime } from '../twitter-runtime.js';
import type { TwitterBuildHost } from './build-host.js';

/** Env shape for in-process X account proxy (tests may still use optional TwitterProxy Fetcher). */
export type TwitterAccountProxyEnv = {
  TwitterProxy?: { fetch: typeof fetch };
  CREDENTIAL_KEY?: string;
};

export function hasTwitterAccountProxy(env: TwitterAccountProxyEnv | undefined): boolean {
  return (
    typeof env?.TwitterProxy !== 'undefined' ||
    Boolean(
      env?.CREDENTIAL_KEY?.trim() && getTwitterProxyRuntime().hasBundledEncryptedCredentials()
    )
  );
}

/**
 * Whether X accounts can actually serve requests. Unlike {@link hasTwitterAccountProxy}, a credential
 * bundle only counts when it decrypts to at least one X account, since it may hold accounts for other
 * platforms only; without one, requests fall back to the guest API.
 */
export async function hasUsableTwitterAccounts(
  host: Pick<TwitterBuildHost, 'twitterProxy' | 'credentialKey'>
): Promise<boolean> {
  if (typeof host.twitterProxy !== 'undefined') return true;
  if (!host.credentialKey) return false;
  const runtime = getTwitterProxyRuntime();
  try {
    await runtime.initCredentials(host.credentialKey);
  } catch {
    /* A key that doesn't decrypt the bundle (for example after a key rotation) leaves no usable
       X account. Requests use the guest API, as they did when twitterFetch caught this itself.
       The credential loader reports the cause when it fails. */
    return false;
  }
  return runtime.hasDecryptedCredentials();
}
