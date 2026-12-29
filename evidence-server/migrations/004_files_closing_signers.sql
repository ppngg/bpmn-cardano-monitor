-- Several files per step, two-person tasks, new end states and the closing step.

-- One row per file of a manifest, in manifest order. Replaces the single file columns.
CREATE TABLE evidence_manifest_files (
    manifest_hash      BYTEA NOT NULL REFERENCES evidence_manifests (manifest_hash) ON DELETE CASCADE,
    position           INTEGER NOT NULL CHECK (position >= 0),
    file_hash          BYTEA NOT NULL REFERENCES evidence_files (file_hash),
    file_name          TEXT NOT NULL,
    media_type         TEXT NOT NULL,
    PRIMARY KEY (manifest_hash, position),
    UNIQUE (manifest_hash, file_hash)
);
INSERT INTO evidence_manifest_files (manifest_hash, position, file_hash, file_name, media_type)
SELECT manifest_hash, 0, file_hash, original_file_name, manifest_json->>'mediaType' FROM evidence_manifests;

DROP VIEW evidence_audit;
ALTER TABLE evidence_manifests DROP COLUMN file_hash;
ALTER TABLE evidence_manifests DROP COLUMN original_file_name;

-- 'finished': an end state is reached. 'closed': the token was burned and the deposit returned.
ALTER TABLE processes DROP CONSTRAINT processes_status_check;
UPDATE processes SET status = 'finished' WHERE status = 'archived';
ALTER TABLE processes ADD CONSTRAINT processes_status_check CHECK (status IN ('active', 'finished', 'closed'));
ALTER TABLE processes ADD COLUMN depositor TEXT;       -- null: first contract version, cannot be closed
ALTER TABLE processes ADD COLUMN closed_tx_hash TEXT;
ALTER TABLE processes ADD CHECK ((status = 'closed') = (closed_tx_hash IS NOT NULL));

-- A closing transaction leaves no process output, so it has no datum and no output index.
ALTER TABLE transitions ALTER COLUMN output_index DROP NOT NULL;
ALTER TABLE transitions ALTER COLUMN datum_cbor DROP NOT NULL;
ALTER TABLE transitions ADD CHECK (task_id = 'close_process' OR (output_index IS NOT NULL AND datum_cbor IS NOT NULL));
-- Every role that had to sign, first signer first. signer_key_hash stays the first signer's key.
ALTER TABLE transitions ADD COLUMN signers TEXT[];
UPDATE transitions SET signers = ARRAY[role];
ALTER TABLE transitions ALTER COLUMN signers SET NOT NULL;

ALTER TABLE verification_runs DROP CONSTRAINT verification_runs_result_check;
ALTER TABLE verification_runs ADD CONSTRAINT verification_runs_result_check CHECK (result IN (
    'verified', 'manifest_mismatch', 'manifest_invalid', 'binding_mismatch', 'file_mismatch',
    'manifest_missing', 'file_missing', 'store_unavailable', 'error', 'database_mismatch', 'archive_record_mismatch'));

-- Every evidence-bearing transition, joined to what the store holds for it.
CREATE VIEW evidence_audit AS
SELECT t.network, t.policy_id, t.step, t.task_id, t.tx_hash, t.block_time,
       encode(t.evidence_hash, 'hex') AS evidence_hash,
       m.status AS manifest_status,
       (m.manifest_hash IS NOT NULL) AS manifest_stored,
       f.file_count, f.file_names, f.total_bytes,
       v.result AS last_check,
       v.checked_at AS last_checked_at
FROM transitions t
LEFT JOIN evidence_manifests m ON m.manifest_hash = t.evidence_hash
LEFT JOIN LATERAL (
    SELECT count(*) AS file_count, array_agg(mf.file_name ORDER BY mf.position) AS file_names, sum(e.byte_length) AS total_bytes
    FROM evidence_manifest_files mf JOIN evidence_files e USING (file_hash)
    WHERE mf.manifest_hash = t.evidence_hash
) f ON true
LEFT JOIN LATERAL (
    SELECT result, checked_at FROM verification_runs v
    WHERE v.network = t.network AND v.tx_hash = t.tx_hash
    ORDER BY checked_at DESC, run_id DESC LIMIT 1
) v ON true
WHERE t.evidence_hash IS NOT NULL;
