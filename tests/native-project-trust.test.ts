import { expect, test } from 'vitest';
import { withTrustedProject } from '../scripts/native-project-trust.js';
test('preserves unrelated settings and supports retrying an exact already-trusted project', () => {
  const before = 'model = "fixture"\n[projects."/other"]\ntrust_level = "untrusted"\n';
  const next = withTrustedProject(before, '/private/trial');
  expect(next.startsWith(before)).toBe(true);
  expect(next).toContain('[projects."/private/trial"]\ntrust_level = "trusted"');
  expect(withTrustedProject(next, '/private/trial')).toBe(next);
});
test('does not override conflicting, missing or duplicate exact-project assignments', () => {
  for (const body of [
    'trust_level = "untrusted"',
    'other = "trusted"',
    'trust_level = "trusted"\ntrust_level = "untrusted"',
  ])
    expect(() => withTrustedProject(`[projects."/trial"]\n${body}\n`, '/trial')).toThrow();
  expect(() =>
    withTrustedProject(
      '[projects."/trial"]\ntrust_level = "trusted"\n[projects."/trial"]\ntrust_level = "trusted"',
      '/trial',
    ),
  ).toThrow();
});
