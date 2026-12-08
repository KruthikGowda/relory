CREATE TABLE app.rate_limit_buckets (
  key_hash text PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  hits integer NOT NULL CHECK (hits > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX rate_limit_expiry ON app.rate_limit_buckets(expires_at,key_hash);
REVOKE ALL ON app.rate_limit_buckets FROM PUBLIC,context_app,context_worker;

CREATE FUNCTION app.consume_rate_limit(request_key_hash text, requested_max integer, requested_window_ms integer)
RETURNS TABLE(current_count integer, ttl_ms integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  now_at timestamptz := clock_timestamp();
  bucket_hits integer;
  bucket_expiry timestamptz;
BEGIN
  IF request_key_hash !~ '^[0-9a-f]{64}$'
     OR requested_max < 1 OR requested_max > 100000
     OR requested_window_ms < 1000 OR requested_window_ms > 3600000 THEN
    RAISE EXCEPTION 'invalid rate limit request';
  END IF;

  DELETE FROM app.rate_limit_buckets b USING (
    SELECT key_hash FROM app.rate_limit_buckets
    WHERE expires_at<=now_at ORDER BY expires_at,key_hash
    LIMIT 50 FOR UPDATE SKIP LOCKED
  ) expired WHERE b.key_hash=expired.key_hash;

  INSERT INTO app.rate_limit_buckets AS b(key_hash,hits,expires_at)
  VALUES(request_key_hash,1,now_at+requested_window_ms*interval '1 millisecond')
  ON CONFLICT(key_hash) DO UPDATE SET
    hits=CASE WHEN b.expires_at<=now_at THEN 1 ELSE b.hits+1 END,
    expires_at=CASE WHEN b.expires_at<=now_at
      THEN now_at+requested_window_ms*interval '1 millisecond' ELSE b.expires_at END
  RETURNING b.hits,b.expires_at INTO bucket_hits,bucket_expiry;

  RETURN QUERY SELECT bucket_hits,
    GREATEST(1,CEIL(EXTRACT(EPOCH FROM(bucket_expiry-clock_timestamp()))*1000)::integer);
END;
$$;
REVOKE ALL ON FUNCTION app.consume_rate_limit(text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.consume_rate_limit(text,integer,integer) TO context_app;
