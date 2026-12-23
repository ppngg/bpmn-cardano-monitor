// Server-side integrity check: re-reads the process from the chain, then checks every evidence
// commitment against the database and the evidence files on disk, and logs each result.
//
// The chain read is fresh on every run, so a database that was edited after the sync is caught
// ("database_mismatch") instead of being trusted.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildSync } from "./chain-sync.mjs";
import { canonicalizeManifest } from "./manifest.mjs";
import definition from "../src/domain/transitions.json" with { type: "json" };

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readOrNull = (path) => readFile(path).catch(() => null);
const TASK_ROLE = new Map(definition.transitions.map((transition) => [transition.taskId, transition.role]));

export const RESULT_TEXT = {
  verified: "Verified",
  database_mismatch: "Database disagrees with the chain",
  manifest_missing: "Manifest missing",
  manifest_mismatch: "Manifest altered",
  manifest_invalid: "Manifest invalid",
  binding_mismatch: "Manifest bound to another step or role",
  file_missing: "File missing",
  file_mismatch: "File altered",
  error: "Check failed",
};

/** Checks one commitment. `manifestBytes` is the database copy, or the disk copy if the database has none. */
export async function checkCommitment({ db, dataDir, network, policyId, instanceId, transition, stored }) {
  const onChainHash = transition.evidenceHash;
  const result = (status, detail, extra = {}) => ({ step: transition.step, taskId: transition.taskId, txHash: transition.txHash, onChainHash, status, detail, ...extra });

  if (!stored || stored.txHash !== transition.txHash || stored.evidenceHash !== onChainHash) {
    return result("database_mismatch", stored
      ? `The database has evidence hash ${stored.evidenceHash ?? "none"} for step ${transition.step}; the chain has ${onChainHash}.`
      : `Step ${transition.step} is on the chain but not in the database.`);
  }
  const fromDb = await db.getManifestBytes(onChainHash);
  const onDisk = await readOrNull(join(dataDir, "manifests", onChainHash));
  const manifestBytes = fromDb ?? onDisk;
  if (!manifestBytes) return result("manifest_missing", "Neither the database nor the evidence folder holds a manifest with the on-chain hash.");
  const manifestHash = sha256(manifestBytes);
  if (manifestHash !== onChainHash) {
    return result("manifest_mismatch", `The ${fromDb ? "database" : "disk"} manifest hashes to ${manifestHash}, not the on-chain value.`, { manifestHash });
  }
  const notes = [];
  if (fromDb && onDisk && sha256(onDisk) !== onChainHash) notes.push("the disk copy of the manifest was altered; the database copy is intact");
  if (fromDb && !onDisk) notes.push("the disk copy of the manifest is missing; the database copy is intact");
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString("utf8")); } catch { return result("manifest_invalid", "The manifest is not JSON.", { manifestHash }); }
  if (manifest.schemaVersion !== 1 || canonicalizeManifest(manifest) !== manifestBytes.toString("utf8")) {
    return result("manifest_invalid", "The manifest is not a canonical v1 manifest.", { manifestHash });
  }
  if (manifest.processInstanceId !== instanceId || manifest.stepNumber !== transition.step || manifest.taskId !== transition.taskId) {
    return result("binding_mismatch", `The manifest is bound to ${manifest.taskId} step ${manifest.stepNumber}.`, { manifestHash });
  }
  if (manifest.submittedBy !== TASK_ROLE.get(manifest.taskId)) {
    return result("binding_mismatch", `The manifest names ${manifest.submittedBy} as submitter, but ${manifest.taskId} is a task of the ${TASK_ROLE.get(manifest.taskId) ?? "unknown"} role.`, { manifestHash });
  }
  const file = await readOrNull(join(dataDir, "blobs", manifest.fileHash));
  if (!file) return result("file_missing", `${manifest.fileName} (${manifest.fileHash.slice(0, 12)}…) is not in the evidence folder.`, { manifestHash, fileName: manifest.fileName });
  const fileHash = sha256(file);
  if (fileHash !== manifest.fileHash || file.length !== manifest.fileSize) {
    return result("file_mismatch", `${manifest.fileName} hashes to ${fileHash.slice(0, 12)}…, the manifest says ${manifest.fileHash.slice(0, 12)}….`, { manifestHash, fileHash, fileName: manifest.fileName });
  }
  return result("verified", notes.length ? `Verified; note: ${notes.join("; ")}.` : "File and manifest match the on-chain commitment.", { manifestHash, fileHash, fileName: manifest.fileName });
}

/**
 * Re-reads the process from `source` (Koios or Yaci Store), checks every evidence commitment and,
 * when `record` is true, writes one verification_runs row per commitment.
 */
export async function checkProcess({ db, dataDir, source, network = "preview", policyId, record = true, sourceLabel = network }) {
  const hashes = [...new Set((await source.assetTxs(policyId)).map((row) => row.tx_hash))];
  if (!hashes.length) throw Object.assign(new Error(`No transactions found for process ${policyId} on ${network}.`), { status: 404 });
  const chain = buildSync(await source.txInfo(hashes), policyId);
  const stored = new Map((await db.getStoredTransitions(network, policyId)).map((row) => [row.step, row]));
  const results = [];
  for (const transition of chain.transitions) {
    // The database must agree with the chain on every step, with or without evidence.
    const row = stored.get(transition.step);
    if (!transition.evidenceHash) {
      if (row && (row.txHash !== transition.txHash || row.evidenceHash)) {
        results.push({ step: transition.step, taskId: transition.taskId, txHash: transition.txHash, onChainHash: null, status: "database_mismatch",
          detail: `The database records ${row.evidenceHash ? `evidence ${row.evidenceHash}` : `transaction ${row.txHash}`} for step ${transition.step}, which the chain does not.` });
      }
      continue;
    }
    results.push(await checkCommitment({ db, dataDir, network, policyId, instanceId: chain.process.instanceId, transition, stored: row }));
  }
  if (record) {
    for (const item of results) {
      await db.insertVerification(network, {
        txHash: item.txHash, onChainHash: item.onChainHash ?? "00".repeat(32), recomputedManifestHash: item.manifestHash ?? null,
        recomputedFileHash: item.fileHash ?? null, result: item.status, source: `server: fresh ${sourceLabel} read`,
        checkedBy: "server", detail: item.detail, step: item.step, policyId,
      });
    }
  }
  const failed = results.filter((item) => item.status !== "verified");
  return {
    policyId, network, checkedAt: new Date().toISOString(), instanceId: chain.process.instanceId,
    currentState: chain.process.currentState, transitions: chain.transitions.length,
    commitments: results.filter((item) => item.onChainHash).length, verified: results.length - failed.length, failed: failed.length,
    chainWarnings: chain.warnings, results,
  };
}

export function integrityReportMarkdown(report) {
  return [
    `# Evidence integrity check: process ${report.policyId}`,
    "",
    `Checked ${report.checkedAt} on ${report.network}. The chain was read fresh; files and manifests were re-hashed.`,
    "",
    `- Transitions on chain: ${report.transitions}`,
    `- Evidence commitments checked: ${report.commitments}`,
    `- Verified: ${report.verified}, failed: ${report.failed}`,
    ...(report.chainWarnings.length ? [`- Chain warnings: ${report.chainWarnings.join("; ")}`] : []),
    "",
    "| Step | Task | Result | Detail | Tx |",
    "|---|---|---|---|---|",
    ...report.results.map((item) => `| ${item.step} | ${item.taskId} | ${item.status === "verified" ? "✅" : "❌"} ${RESULT_TEXT[item.status] ?? item.status} | ${item.detail} | \`${item.txHash.slice(0, 16)}…\` |`),
    "",
  ].join("\n");
}
