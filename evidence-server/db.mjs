// PostgreSQL access for the evidence server. Enabled when DATABASE_URL is set.

import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { depthOf } from "./confirmation.mjs";
import { manifestFiles } from "./manifest.mjs";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const hex = (value) => Buffer.from(value, "hex");
const toHex = (value) => (value == null ? null : Buffer.from(value).toString("hex"));

/** Applies every migrations/*.sql not yet recorded in schema_migrations, in name order. */
export async function migrate(pool) {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map((row) => row.name));
    const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
    const applied = [];
    for (const name of files) {
      if (done.has(name)) continue;
      await client.query("BEGIN");
      try {
        await client.query(await readFile(join(MIGRATIONS_DIR, name), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${name} failed: ${error.message}`);
      }
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => undefined);
    client.release();
  }
}

export function createDatabase(connectionString) {
  const pool = new pg.Pool({ connectionString });

  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    pool,
    migrate: () => migrate(pool),
    close: () => pool.end(),
    transaction,

    async ping() {
      await pool.query("SELECT 1");
    },

    /** Records a stored manifest and its files. Idempotent: the same bytes give the same rows. */
    async insertManifest({ manifestHash, canonicalBytes, manifest }) {
      await transaction(async (client) => {
        await client.query(
          `INSERT INTO evidence_manifests (manifest_hash, canonical_bytes, manifest_json, schema_version,
             instance_id, step_number, task_id, submitted_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (manifest_hash) DO NOTHING`,
          [hex(manifestHash), canonicalBytes, manifest, manifest.schemaVersion, manifest.processInstanceId,
            manifest.stepNumber, manifest.taskId, manifest.submittedBy],
        );
        for (const [position, file] of manifestFiles(manifest).entries()) {
          await client.query(
            `INSERT INTO evidence_files (file_hash, byte_length, media_type, storage_key)
             VALUES ($1, $2, $3, $4) ON CONFLICT (file_hash) DO NOTHING`,
            [hex(file.fileHash), file.fileSize, file.mediaType, `blobs/${file.fileHash}`],
          );
          await client.query(
            `INSERT INTO evidence_manifest_files (manifest_hash, position, file_hash, file_name, media_type)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [hex(manifestHash), position, hex(file.fileHash), file.fileName, file.mediaType],
          );
        }
      });
    },

    async getManifestBytes(manifestHash) {
      const { rows } = await pool.query("SELECT canonical_bytes FROM evidence_manifests WHERE manifest_hash = $1", [hex(manifestHash)]);
      return rows[0]?.canonical_bytes ?? null;
    },

    /** Writes a synced process, all its transitions and the checkpoint in one transaction. */
    async saveSync(network, sync, chain = {}) {
      return transaction(async (client) => {
        const { process: p, transitions } = sync;
        await client.query(
          `INSERT INTO processes (network, policy_id, instance_id, model_hash, roles, script_address, creation_tx_hash,
             current_state, current_step, current_tx_hash, status, depositor, closed_tx_hash, validator)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (network, policy_id) DO UPDATE SET current_state = EXCLUDED.current_state,
             current_step = EXCLUDED.current_step, current_tx_hash = EXCLUDED.current_tx_hash,
             status = EXCLUDED.status, closed_tx_hash = EXCLUDED.closed_tx_hash, validator = EXCLUDED.validator, updated_at = now()`,
          [network, p.policyId, p.instanceId, hex(p.modelHash), p.roles, p.scriptAddress, p.creationTxHash,
            p.currentState, p.currentStep, p.currentTxHash, p.status, p.depositor, p.closedTxHash, p.validator ?? null],
        );
        // Rollback handling: whatever we stored that the chain no longer says is moved to
        // orphaned_transitions, and the evidence it confirmed goes back to 'stored'.
        const onChain = new Map(transitions.map((t) => [t.step, t.txHash]));
        const stored = (await client.query(
          "SELECT tx_hash, step, task_id, to_state, evidence_hash, block_height FROM transitions WHERE network = $1 AND policy_id = $2",
          [network, p.policyId])).rows;
        const orphaned = [];
        for (const row of stored) {
          const current = onChain.get(row.step);
          if (current === row.tx_hash) continue;
          const reason = current ? "replaced" : "no_longer_on_chain";
          await client.query(
            `INSERT INTO orphaned_transitions (network, tx_hash, policy_id, step, task_id, to_state, evidence_hash, block_height, reason, replaced_by_tx)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [network, row.tx_hash, p.policyId, row.step, row.task_id, row.to_state, row.evidence_hash, row.block_height, reason, current ?? null]);
          await client.query("DELETE FROM transitions WHERE network = $1 AND tx_hash = $2", [network, row.tx_hash]);
          await client.query(
            "UPDATE evidence_manifests SET status = 'stored', confirmed_tx_hash = NULL WHERE confirmed_tx_hash = $1 AND network = $2",
            [row.tx_hash, network]);
          orphaned.push({ txHash: row.tx_hash, step: row.step, reason, replacedBy: current ?? null });
        }
        let confirmed = 0;
        for (const t of transitions) {
          await client.query(
            `INSERT INTO transitions (network, tx_hash, policy_id, step, task_id, from_state, to_state, role,
               signer_key_hash, evidence_hash, output_index, datum_cbor, block_height, block_time, fee_lovelace, signers)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
             ON CONFLICT (network, tx_hash) DO UPDATE SET block_height = EXCLUDED.block_height,
               block_time = EXCLUDED.block_time, synced_at = now()`,
            [network, t.txHash, p.policyId, t.step, t.taskId, t.fromState, t.toState, t.role, t.signerKeyHash,
              t.evidenceHash ? hex(t.evidenceHash) : null, t.outputIndex, t.datumCbor ? hex(t.datumCbor) : null, t.blockHeight,
              t.blockTime, t.feeLovelace, t.signers],
          );
          if (t.evidenceHash) {
            const result = await client.query(
              `UPDATE evidence_manifests SET status = 'confirmed', confirmed_tx_hash = $1, network = $2, policy_id = $3
               WHERE manifest_hash = $4 AND instance_id = $5 AND step_number = $6 AND task_id = $7`,
              [t.txHash, network, p.policyId, hex(t.evidenceHash), p.instanceId, t.step, t.taskId],
            );
            confirmed += result.rowCount;
          }
        }
        const last = transitions.at(-1);
        await client.query(
          `INSERT INTO sync_checkpoints (network, policy_id, last_tx_hash, last_block_height, transitions, warnings,
             tip_height, security_param, orphaned)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (network, policy_id) DO UPDATE SET last_tx_hash = EXCLUDED.last_tx_hash,
             last_block_height = EXCLUDED.last_block_height, transitions = EXCLUDED.transitions,
             warnings = EXCLUDED.warnings, tip_height = EXCLUDED.tip_height,
             security_param = EXCLUDED.security_param, orphaned = EXCLUDED.orphaned, synced_at = now()`,
          [network, p.policyId, last.txHash, last.blockHeight, transitions.length, JSON.stringify(sync.warnings),
            chain.tipHeight ?? null, chain.securityParam ?? null, orphaned.length],
        );
        return { transitions: transitions.length, manifestsConfirmed: confirmed, orphaned };
      });
    },

    /** Manifests never committed by a confirmed transaction after `hours` are kept but marked orphaned. */
    async markOrphans(hours = 24) {
      const { rowCount } = await pool.query(
        "UPDATE evidence_manifests SET status = 'orphaned' WHERE status = 'stored' AND created_at < now() - make_interval(hours => $1)",
        [hours],
      );
      return rowCount;
    },

    /**
     * Every process the database knows on this network, for the dashboard: current position,
     * model, first and last on-chain activity, fees, and the evidence picture (commitments and the
     * latest check of each). All figures come from the projection, which only follows the chain.
     */
    async listProcesses(network) {
      const { rows } = await pool.query(
        `SELECT p.policy_id, p.instance_id, p.current_state, p.current_step, p.current_tx_hash, p.status, p.depositor, p.validator, p.updated_at, p.roles,
                c.synced_at, c.orphaned, d.model_id AS model_name, d.is_placeholder AS model_placeholder,
                t.started_at, t.last_activity, t.commitments, t.fees,
                e.verified, e.failed
         FROM processes p
         LEFT JOIN sync_checkpoints c USING (network, policy_id)
         LEFT JOIN process_definitions d ON d.model_hash = p.model_hash
         LEFT JOIN LATERAL (SELECT min(block_time) AS started_at, max(block_time) AS last_activity,
                                   count(evidence_hash) AS commitments, sum(fee_lovelace) AS fees
                            FROM transitions t WHERE t.network = p.network AND t.policy_id = p.policy_id) t ON true
         LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE r.result = 'verified') AS verified,
                                   count(*) FILTER (WHERE r.result IS NOT NULL AND r.result <> 'verified') AS failed
                            FROM transitions t2
                            LEFT JOIN LATERAL (SELECT result FROM verification_runs v
                              WHERE v.network = t2.network AND v.tx_hash = t2.tx_hash ORDER BY checked_at DESC, run_id DESC LIMIT 1) r ON true
                            WHERE t2.network = p.network AND t2.policy_id = p.policy_id AND t2.evidence_hash IS NOT NULL) e ON true
         WHERE p.network = $1 ORDER BY coalesce(t.last_activity, p.updated_at) DESC, p.policy_id`, [network]);
      return rows.map((row) => ({
        policyId: row.policy_id, instanceId: row.instance_id, currentState: row.current_state,
        currentStep: row.current_step, currentTxHash: row.current_tx_hash, status: row.status, closable: row.depositor != null, validator: row.validator, updatedAt: row.updated_at, syncedAt: row.synced_at,
        roles: row.roles, model: row.model_name == null ? null : { modelId: row.model_name, placeholder: row.model_placeholder },
        startedAt: row.started_at, lastActivity: row.last_activity, orphaned: row.orphaned ?? 0,
        feesLovelace: row.fees == null ? null : String(row.fees),
        evidence: { commitments: Number(row.commitments ?? 0), verified: Number(row.verified ?? 0), failed: Number(row.failed ?? 0) },
      }));
    },

    /** One process with each transition, its manifest, file metadata and latest check. */
    async getProcess(network, policyId) {
      const process = (await pool.query(
        `SELECT p.*, c.synced_at, c.warnings, c.tip_height, c.security_param, d.model_id AS model_name, d.source_file AS model_file,
                d.is_placeholder AS model_placeholder, d.consistency AS model_consistency
         FROM processes p LEFT JOIN sync_checkpoints c USING (network, policy_id)
         LEFT JOIN process_definitions d ON d.model_hash = p.model_hash
         WHERE p.network = $1 AND p.policy_id = $2`, [network, policyId])).rows[0];
      if (!process) return null;
      const { rows } = await pool.query(
        `SELECT t.*, m.status AS manifest_status, m.manifest_json, f.files, v.result AS last_check, v.checked_at AS last_checked_at
         FROM transitions t
         LEFT JOIN evidence_manifests m ON m.manifest_hash = t.evidence_hash
         LEFT JOIN LATERAL (SELECT json_agg(json_build_object('fileName', mf.file_name, 'fileHash', encode(mf.file_hash, 'hex'),
                                    'byteLength', e.byte_length, 'mediaType', mf.media_type) ORDER BY mf.position) AS files
                            FROM evidence_manifest_files mf JOIN evidence_files e USING (file_hash)
                            WHERE mf.manifest_hash = m.manifest_hash) f ON true
         LEFT JOIN LATERAL (SELECT result, checked_at FROM verification_runs v
           WHERE v.network = t.network AND v.tx_hash = t.tx_hash ORDER BY checked_at DESC, run_id DESC LIMIT 1) v ON true
         WHERE t.network = $1 AND t.policy_id = $2 ORDER BY t.step`, [network, policyId]);
      return {
        policyId: process.policy_id,
        instanceId: process.instance_id,
        modelHash: toHex(process.model_hash),
        model: process.model_name == null ? null : {
          modelId: process.model_name, file: process.model_file, placeholder: process.model_placeholder,
          problems: process.model_consistency ?? [],
        },
        roles: process.roles,
        scriptAddress: process.script_address,
        creationTxHash: process.creation_tx_hash,
        currentState: process.current_state,
        currentStep: process.current_step,
        currentTxHash: process.current_tx_hash,
        status: process.status,
        depositor: process.depositor,
        validator: process.validator,
        closedTxHash: process.closed_tx_hash,
        syncedAt: process.synced_at,
        warnings: process.warnings ?? [],
        tipHeight: process.tip_height == null ? null : Number(process.tip_height),
        securityParam: process.security_param,
        orphaned: (await pool.query(
          `SELECT tx_hash, step, reason, replaced_by_tx, orphaned_at FROM orphaned_transitions
           WHERE network = $1 AND policy_id = $2 ORDER BY orphaned_at, step`, [network, policyId])).rows.map((row) => ({
          txHash: row.tx_hash, step: row.step, reason: row.reason, replacedBy: row.replaced_by_tx, orphanedAt: row.orphaned_at })),
        transitions: rows.map((row) => ({
          ...depthOf(network, Number(row.block_height), process.tip_height == null ? null : Number(process.tip_height), process.security_param),
          txHash: row.tx_hash,
          step: row.step,
          taskId: row.task_id,
          fromState: row.from_state,
          toState: row.to_state,
          role: row.role,
          signers: row.signers,
          signerKeyHash: row.signer_key_hash,
          blockHeight: Number(row.block_height),
          blockTime: row.block_time,
          feeLovelace: row.fee_lovelace,
          evidenceHash: toHex(row.evidence_hash),
          evidence: row.evidence_hash ? {
            stored: row.manifest_status != null,
            status: row.manifest_status,
            files: row.files ?? [],
            manifest: row.manifest_json,
          } : null,
          lastCheck: row.last_check ? { result: row.last_check, checkedAt: row.last_checked_at } : null,
        })),
      };
    },

    /** Registers a BPMN model file under the SHA-256 of its bytes. */
    async registerModel({ hash, modelId, file, bytes, problems }) {
      await pool.query(
        `INSERT INTO process_definitions (model_hash, model_id, source_file, bpmn_xml, consistency)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (model_hash) DO UPDATE SET consistency = EXCLUDED.consistency`,
        [hex(hash), modelId, file, bytes, JSON.stringify(problems)],
      );
    },

    /** Transitions as stored, for comparing the database with a fresh chain read. */
    async getStoredTransitions(network, policyId) {
      const { rows } = await pool.query(
        "SELECT tx_hash, step, task_id, evidence_hash FROM transitions WHERE network = $1 AND policy_id = $2 ORDER BY step",
        [network, policyId]);
      return rows.map((row) => ({ txHash: row.tx_hash, step: row.step, taskId: row.task_id, evidenceHash: toHex(row.evidence_hash) }));
    },

    async insertVerification(network, run) {
      const { rows } = await pool.query(
        `INSERT INTO verification_runs (network, tx_hash, on_chain_hash, recomputed_manifest_hash, recomputed_file_hash,
           result, source, checked_by, detail, step, policy_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING run_id, checked_at`,
        [network, run.txHash, hex(run.onChainHash), run.recomputedManifestHash ? hex(run.recomputedManifestHash) : null,
          run.recomputedFileHash ? hex(run.recomputedFileHash) : null, run.result, run.source, run.checkedBy,
          run.detail ?? null, run.step ?? null, run.policyId ?? null],
      );
      return { runId: Number(rows[0].run_id), checkedAt: rows[0].checked_at };
    },
  };
}
