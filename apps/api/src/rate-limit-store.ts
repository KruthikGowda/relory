import type { Database } from '../../../packages/storage/src/index.js';
import { rateLimitDigest } from '../../../packages/security/src/index.js';

type RateLimitResult = { current: number; ttl: number };
type RateLimitCallback = (error: Error | null, result?: RateLimitResult) => void;

export function createDatabaseRateLimitStore(db: Database, hmacKey: Uint8Array) {
  return class DatabaseRateLimitStore {
    constructor(_options: unknown) {}

    incr(key: string, callback: RateLimitCallback, timeWindow: number, max: number): void {
      const digest = rateLimitDigest(`${max}:${timeWindow}:${key}`, hmacKey);
      void db
        .query('SELECT * FROM app.consume_rate_limit($1,$2,$3)', [digest, max, timeWindow])
        .then((result) => {
          const row = result.rows[0];
          if (!row) throw new Error('Shared rate limit unavailable');
          callback(null, {
            current: Number(row.current_count),
            ttl: Number(row.ttl_ms),
          });
        })
        .catch(() => callback(new Error('Shared rate limit unavailable')));
    }

    child(): DatabaseRateLimitStore {
      return this;
    }
  };
}
