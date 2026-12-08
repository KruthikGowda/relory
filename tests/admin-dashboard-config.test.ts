import { expect, test } from 'vitest';
import { adminDashboardBinding } from '../scripts/admin-dashboard-config.js';
test('alternate dashboard port remains a fixed loopback origin', () => {
  expect(adminDashboardBinding(undefined)).toEqual({
    host: '127.0.0.1',
    port: 3001,
    origin: 'http://127.0.0.1:3001',
  });
  expect(adminDashboardBinding('3718')).toEqual({
    host: '127.0.0.1',
    port: 3718,
    origin: 'http://127.0.0.1:3718',
  });
  for (const value of ['0', '80', '65536', '-3718', '1e4', '0.0.0.0:3718', 'https://host'])
    expect(() => adminDashboardBinding(value)).toThrow();
});
