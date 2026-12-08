ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','session.create','session.revoke',
  'source.register','source.disable','source.credential.set','source.credential.clear'
));

ALTER TABLE app.source_registry
  ADD COLUMN provider_credential_ciphertext bytea CHECK (
    provider_credential_ciphertext IS NULL OR octet_length(provider_credential_ciphertext) BETWEEN 1 AND 8192
  ),
  ADD COLUMN provider_credential_nonce bytea CHECK (
    provider_credential_nonce IS NULL OR octet_length(provider_credential_nonce)=12
  ),
  ADD COLUMN provider_credential_tag bytea CHECK (
    provider_credential_tag IS NULL OR octet_length(provider_credential_tag)=16
  );
ALTER TABLE app.source_registry ADD CONSTRAINT provider_credential_envelope_valid CHECK (
  (provider_credential_ciphertext IS NULL AND provider_credential_nonce IS NULL AND provider_credential_tag IS NULL)
  OR (provider_credential_ciphertext IS NOT NULL AND provider_credential_nonce IS NOT NULL AND provider_credential_tag IS NOT NULL)
);

DO $$ BEGIN
  CREATE ROLE context_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER ROLE context_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT USAGE ON SCHEMA app TO context_worker;

CREATE FUNCTION app.source_provider_credential(requested_source uuid)
RETURNS TABLE (nonce bytea,ciphertext bytea,auth_tag bytea)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.provider_credential_nonce,s.provider_credential_ciphertext,s.provider_credential_tag
  FROM app.source_registry s
  WHERE s.id=requested_source AND s.state='registered'
    AND s.provider_credential_ciphertext IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.source_provider_credential(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_provider_credential(uuid) TO context_worker;
