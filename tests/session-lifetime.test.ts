import { expect, test } from 'vitest';
import {
  DEFAULT_USER_SESSION_TTL_SECONDS,
  MAX_USER_SESSION_TTL_SECONDS,
  validSessionLifetime,
} from '../scripts/session-lifetime.js';
test('ordinary opaque users can explicitly receive thirty days; default remains eight hours', () => {
  expect(DEFAULT_USER_SESSION_TTL_SECONDS).toBe(28800);
  expect(MAX_USER_SESSION_TTL_SECONDS).toBe(2592000);
  for (const ttl of [60, 28800, 604800, 2592000]) expect(validSessionLifetime(ttl)).toBe(true);
  for (const ttl of [0, 59, -1, 2592001, Infinity, NaN, 60.5])
    expect(validSessionLifetime(ttl)).toBe(false);
});
test('source publishers never inherit the long-lived user exception', () => {
  expect(validSessionLifetime(28800, true)).toBe(true);
  expect(validSessionLifetime(28801, true)).toBe(false);
  expect(validSessionLifetime(604800, true)).toBe(false);
  expect(validSessionLifetime(2592000, true)).toBe(false);
});
