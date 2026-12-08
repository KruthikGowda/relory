import { expect, test } from 'vitest';
import { operatorProfileSchema } from '../scripts/operator-profile-schema.js';
const base = {
  organization_id: '00000000-0000-4000-8000-000000000001',
  subject_id: '00000000-0000-4000-8000-000000000002',
  display_name: 'Pilot person',
  username: 'pilot-person',
};
test('directory accepts usernames and scoped GitLab identifiers, without accepting emails', () => {
  expect(operatorProfileSchema.parse(base).identity_provider).toBe('local');
  expect(
    operatorProfileSchema.parse({
      ...base,
      identity_provider: 'gitlab',
      provider_host: 'GitLab.com',
      provider_user_id: '42',
    }),
  ).toMatchObject({ provider_host: 'gitlab.com', provider_user_id: '42' });
  expect(
    operatorProfileSchema.safeParse({ ...base, email: 'person@example.invalid' }).success,
  ).toBe(false);
  for (const input of [
    { ...base, username: 'person@example.invalid' },
    { ...base, identity_provider: 'gitlab' },
    { ...base, provider_user_id: '42' },
    {
      ...base,
      identity_provider: 'gitlab',
      provider_host: 'https://gitlab.com',
      provider_user_id: '42',
    },
  ])
    expect(operatorProfileSchema.safeParse(input).success).toBe(false);
});
