-- Directory identity labels only; membership and authentication remain separate.
ALTER TABLE app.operator_subject_profiles
 ADD COLUMN identity_provider text NOT NULL DEFAULT 'local' CHECK(identity_provider IN ('local','gitlab')),
 ADD COLUMN username text CHECK(username IS NULL OR username ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$'),
 ADD COLUMN provider_host text CHECK(provider_host IS NULL OR (length(provider_host) BETWEEN 1 AND 253 AND provider_host ~ '^[a-z0-9][a-z0-9.-]*$')),
 ADD COLUMN provider_user_id text CHECK(provider_user_id IS NULL OR provider_user_id ~ '^[0-9]{1,64}$'),
 ADD CONSTRAINT operator_profile_provider_fields CHECK(
  (identity_provider='local' AND provider_host IS NULL AND provider_user_id IS NULL)
  OR (identity_provider='gitlab' AND provider_host IS NOT NULL)
 );
CREATE UNIQUE INDEX operator_profile_username ON app.operator_subject_profiles
 (organization_id,identity_provider,(coalesce(provider_host,'')),(lower(username))) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX operator_profile_provider_id ON app.operator_subject_profiles
 (organization_id,identity_provider,(coalesce(provider_host,'')),provider_user_id) WHERE provider_user_id IS NOT NULL;
ALTER TABLE app.operator_subject_profiles DROP COLUMN email;
