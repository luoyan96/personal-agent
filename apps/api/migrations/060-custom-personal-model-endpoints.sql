CREATE TABLE personal_model_configurations_next (
 id TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id), name TEXT NOT NULL,
 provider TEXT NOT NULL CHECK(provider IN ('deepseek','qwen','doubao','custom')), model TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), encrypted_api_key TEXT,
 version INTEGER NOT NULL CHECK(version>=1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 base_url TEXT, capabilities_json TEXT CHECK(capabilities_json IS NULL OR json_valid(capabilities_json)),
 CHECK((provider='custom' AND base_url IS NOT NULL) OR (provider<>'custom' AND base_url IS NULL))
) STRICT;
INSERT INTO personal_model_configurations_next
 (id, member_id, name, provider, model, enabled, encrypted_api_key, version, created_at, updated_at)
 SELECT id, member_id, name, provider, model, enabled, encrypted_api_key, version, created_at, updated_at
 FROM personal_model_configurations;
DROP TABLE personal_model_configurations;
ALTER TABLE personal_model_configurations_next RENAME TO personal_model_configurations;
CREATE INDEX personal_model_owner ON personal_model_configurations(member_id);
