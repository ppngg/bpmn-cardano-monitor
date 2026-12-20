-- Evidence and process database (design: "Evidence and process database design").
-- The chain is the authority. These tables are an audit record that sync rebuilds from Koios;
-- no row here can make evidence valid, because verification always re-hashes against the datum.
-- Hashes are 32-byte SHA-256 values stored as BYTEA.

CREATE TABLE processes (
    network            TEXT NOT NULL DEFAULT 'preview',
    policy_id          TEXT NOT NULL CHECK (policy_id ~ '^[0-9a-f]{56}$'),
    instance_id        TEXT NOT NULL,
    model_hash         BYTEA NOT NULL CHECK (octet_length(model_hash) = 32),
    roles              JSONB NOT NULL,             -- {applicant, reviewer, manager, archivist} key hashes
    script_address     TEXT NOT NULL,
    creation_tx_hash   TEXT NOT NULL,
    current_state      TEXT NOT NULL,
    current_step       INTEGER NOT NULL CHECK (current_step >= 0),
    current_tx_hash    TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('active', 'archived')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (network, policy_id),
    UNIQUE (network, instance_id)
);

CREATE TABLE evidence_files (
    file_hash          BYTEA PRIMARY KEY CHECK (octet_length(file_hash) = 32),
    byte_length        BIGINT NOT NULL CHECK (byte_length >= 0),
    media_type         TEXT NOT NULL,
    storage_backend    TEXT NOT NULL DEFAULT 'local-fs',   -- later 'ipfs', 's3'
    storage_key        TEXT NOT NULL,                      -- e.g. blobs/<hex hash>
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (storage_backend, storage_key)
);

CREATE TABLE evidence_manifests (
    manifest_hash      BYTEA PRIMARY KEY CHECK (octet_length(manifest_hash) = 32),
    canonical_bytes    BYTEA NOT NULL,                     -- exact preimage of the on-chain hash
    manifest_json      JSONB NOT NULL,                     -- same content, for queries
    schema_version     INTEGER NOT NULL,
    instance_id        TEXT NOT NULL,
    step_number        INTEGER NOT NULL CHECK (step_number > 0),
    task_id            TEXT NOT NULL,
    submitted_by       TEXT NOT NULL,
    file_hash          BYTEA NOT NULL REFERENCES evidence_files (file_hash),
    original_file_name TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'stored' CHECK (status IN ('stored', 'confirmed', 'orphaned')),
    network            TEXT,
    policy_id          TEXT,                               -- set when a confirmed transition commits to it
    confirmed_tx_hash  TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((status = 'confirmed') = (confirmed_tx_hash IS NOT NULL)),
    CHECK (sha256(canonical_bytes) = manifest_hash)
);
CREATE INDEX evidence_manifests_instance ON evidence_manifests (instance_id, step_number);

CREATE TABLE transitions (
    network            TEXT NOT NULL DEFAULT 'preview',
    tx_hash            TEXT NOT NULL,
    policy_id          TEXT NOT NULL,
    step               INTEGER NOT NULL CHECK (step >= 0),
    task_id            TEXT NOT NULL,                      -- 'create_process' for step 0
    from_state         TEXT,
    to_state           TEXT NOT NULL,
    role               TEXT NOT NULL,
    signer_key_hash    TEXT NOT NULL,                      -- key the datum assigns to the role; the validator requires it
    evidence_hash      BYTEA CHECK (evidence_hash IS NULL OR octet_length(evidence_hash) = 32),
    output_index       INTEGER NOT NULL,
    datum_cbor         BYTEA NOT NULL,                     -- raw continuing datum, for re-decoding
    block_height       BIGINT NOT NULL,
    block_time         TIMESTAMPTZ NOT NULL,
    fee_lovelace       NUMERIC(20, 0),
    synced_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (network, tx_hash),
    UNIQUE (network, policy_id, step),
    FOREIGN KEY (network, policy_id) REFERENCES processes (network, policy_id)
    -- No foreign key on evidence_hash: the chain can commit to evidence the store never
    -- received; that must show up as a finding (see evidence_audit), not block the sync.
);

-- One row per integrity check. tx_hash is not a foreign key so simulator checks can be logged too.
CREATE TABLE verification_runs (
    run_id                   BIGSERIAL PRIMARY KEY,
    network                  TEXT NOT NULL DEFAULT 'preview',
    tx_hash                  TEXT NOT NULL,
    on_chain_hash            BYTEA NOT NULL CHECK (octet_length(on_chain_hash) = 32),
    recomputed_manifest_hash BYTEA,
    recomputed_file_hash     BYTEA,
    result                   TEXT NOT NULL CHECK (result IN (
        'verified', 'manifest_mismatch', 'manifest_invalid', 'binding_mismatch',
        'file_mismatch', 'manifest_missing', 'file_missing', 'store_unavailable', 'error')),
    source                   TEXT NOT NULL,                -- where the on-chain value came from
    checked_by               TEXT NOT NULL CHECK (checked_by IN ('browser', 'server')),
    checked_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX verification_runs_tx ON verification_runs (network, tx_hash, checked_at DESC);

CREATE TABLE sync_checkpoints (
    network            TEXT NOT NULL,
    policy_id          TEXT NOT NULL,
    last_tx_hash       TEXT NOT NULL,
    last_block_height  BIGINT NOT NULL,
    transitions        INTEGER NOT NULL,
    warnings           JSONB NOT NULL DEFAULT '[]',
    synced_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (network, policy_id),
    FOREIGN KEY (network, policy_id) REFERENCES processes (network, policy_id)
);

-- Every evidence-bearing transition, joined to what the store holds for it.
CREATE VIEW evidence_audit AS
SELECT t.network, t.policy_id, t.step, t.task_id, t.tx_hash, t.block_time,
       encode(t.evidence_hash, 'hex') AS evidence_hash,
       m.status AS manifest_status,
       m.original_file_name,
       encode(m.file_hash, 'hex') AS file_hash,
       f.byte_length,
       (m.manifest_hash IS NOT NULL) AS manifest_stored,
       (f.file_hash IS NOT NULL) AS file_recorded,
       v.result AS last_check,
       v.checked_at AS last_checked_at
FROM transitions t
LEFT JOIN evidence_manifests m ON m.manifest_hash = t.evidence_hash
LEFT JOIN evidence_files f ON f.file_hash = m.file_hash
LEFT JOIN LATERAL (
    SELECT result, checked_at FROM verification_runs v
    WHERE v.network = t.network AND v.tx_hash = t.tx_hash
    ORDER BY checked_at DESC LIMIT 1
) v ON true
WHERE t.evidence_hash IS NOT NULL;
