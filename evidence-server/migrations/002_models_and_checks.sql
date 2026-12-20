-- BPMN model registry, and server-side integrity checks that compare the database with the chain.

CREATE TABLE process_definitions (
    model_hash      BYTEA PRIMARY KEY CHECK (octet_length(model_hash) = 32),
    model_id        TEXT NOT NULL,
    source_file     TEXT,              -- e.g. models/document-approval-v1.bpmn; null for the placeholder
    bpmn_xml        BYTEA,             -- exact bytes; sha256(bpmn_xml) = model_hash
    is_placeholder  BOOLEAN NOT NULL DEFAULT false,
    consistency     JSONB NOT NULL DEFAULT '[]',   -- problems found against the implemented transitions
    registered_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (is_placeholder OR (bpmn_xml IS NOT NULL AND sha256(bpmn_xml) = model_hash))
);

-- Processes created before the BPMN file existed carry this placeholder hash on-chain.
INSERT INTO process_definitions (model_hash, model_id, is_placeholder, consistency)
VALUES (decode('f7a3b98c3dc899742e8da258b368f830e7f6bcaadf98de92760a1635e9a0708b', 'hex'),
        'document-approval-v1 (placeholder, no BPMN file)', true, '[]');

ALTER TABLE verification_runs DROP CONSTRAINT verification_runs_result_check;
ALTER TABLE verification_runs ADD CONSTRAINT verification_runs_result_check CHECK (result IN (
    'verified', 'manifest_mismatch', 'manifest_invalid', 'binding_mismatch', 'file_mismatch',
    'manifest_missing', 'file_missing', 'store_unavailable', 'error', 'database_mismatch'));
ALTER TABLE verification_runs ADD COLUMN detail TEXT;
ALTER TABLE verification_runs ADD COLUMN step INTEGER;
ALTER TABLE verification_runs ADD COLUMN policy_id TEXT;

-- Which model each process committed to, and whether that model is a registered BPMN file.
CREATE VIEW process_models AS
SELECT p.network, p.policy_id, p.current_state, encode(p.model_hash, 'hex') AS model_hash,
       d.model_id, d.source_file, coalesce(d.is_placeholder, false) AS is_placeholder,
       (d.model_hash IS NOT NULL) AS model_registered
FROM processes p LEFT JOIN process_definitions d ON d.model_hash = p.model_hash;
