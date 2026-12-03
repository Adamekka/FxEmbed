import { expect, test } from 'vitest';
import { parseTwitterRelayApiRoot } from '../src/helpers/twitterRelayRoot';

const apiHosts = ['api.kirkyx.com'];

test('an empty relay root disables the relay', () => {
  expect(parseTwitterRelayApiRoot('  ', apiHosts)).toBeNull();
});

test('a relay root is normalized to its origin', () => {
  expect(parseTwitterRelayApiRoot('https://api.fxtwitter.com/', apiHosts)).toBe(
    'https://api.fxtwitter.com'
  );
  expect(parseTwitterRelayApiRoot('https://api.fxtwitter.com:443', apiHosts)).toBe(
    'https://api.fxtwitter.com'
  );
});

test('a relay root the relay cannot use is rejected without echoing it', () => {
  for (const root of [
    'not a url',
    'mailto:someone@example.com',
    'https://api.fxtwitter.com/fxapi',
    'https://api.fxtwitter.com/?token=secret',
    'https://user:secret@api.fxtwitter.com'
  ]) {
    expect(() => parseTwitterRelayApiRoot(root, apiHosts)).toThrow(/^TWITTER_RELAY_API_ROOT /);
    expect(() => parseTwitterRelayApiRoot(root, apiHosts)).not.toThrow(/secret/);
  }
});

test("a relay root pointing at this worker's API is rejected", () => {
  expect(() => parseTwitterRelayApiRoot('https://api.kirkyx.com', apiHosts)).toThrow(
    "must not be one of this worker's API hosts"
  );
});
