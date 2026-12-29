-- 'cancelled': ended before an end state by the depositor and the manager. Like closing, that burns
-- the token and returns the deposit, and leaves no process output.
ALTER TABLE processes DROP CONSTRAINT processes_status_check;
ALTER TABLE processes ADD CONSTRAINT processes_status_check CHECK (status IN ('active', 'finished', 'closed', 'cancelled'));
ALTER TABLE processes DROP CONSTRAINT processes_check;
ALTER TABLE processes ADD CONSTRAINT processes_check CHECK ((status IN ('closed', 'cancelled')) = (closed_tx_hash IS NOT NULL));
ALTER TABLE transitions DROP CONSTRAINT transitions_check;
ALTER TABLE transitions ADD CONSTRAINT transitions_check
    CHECK (task_id IN ('close_process', 'cancel_process') OR (output_index IS NOT NULL AND datum_cbor IS NOT NULL));
