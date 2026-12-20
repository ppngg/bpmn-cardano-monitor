-- Rollback handling and confirmation depth (thesis guide sections 10.6 and 10.7).
--
-- A sync compares the stored transitions with the chain's current answer. A stored transition
-- the chain no longer has (its block was rolled back, or another transaction now holds its step)
-- moves here instead of being deleted silently, and the evidence it had confirmed goes back to
-- 'stored'. The chain stays the trust anchor: the projection only ever follows it.
CREATE TABLE orphaned_transitions (
    orphan_id          BIGSERIAL PRIMARY KEY,
    network            TEXT NOT NULL,
    tx_hash            TEXT NOT NULL,
    policy_id          TEXT NOT NULL,
    step               INTEGER NOT NULL,
    task_id            TEXT NOT NULL,
    to_state           TEXT NOT NULL,
    evidence_hash      BYTEA,
    block_height       BIGINT NOT NULL,
    reason             TEXT NOT NULL CHECK (reason IN ('replaced', 'no_longer_on_chain')),
    replaced_by_tx     TEXT,
    orphaned_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX orphaned_transitions_process ON orphaned_transitions (network, policy_id, step);

-- The chain tip and security parameter seen at the last sync, so the depth of each transition
-- can be reported as of that sync.
ALTER TABLE sync_checkpoints ADD COLUMN tip_height BIGINT;
ALTER TABLE sync_checkpoints ADD COLUMN security_param INTEGER;
ALTER TABLE sync_checkpoints ADD COLUMN orphaned INTEGER NOT NULL DEFAULT 0;
