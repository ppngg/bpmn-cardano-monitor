// Repeatable tamper experiment (thesis evaluation): copies the evidence of one real process into a
// throwaway database and folder, applies one attack at a time, and records whether the integrity
// check catches it. The live database and evidence folder are never modified.

import { cp, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createDatabase } from "./db.mjs";
import { syncProcess } from "./chain-sync.mjs";
import { checkProcess, RESULT_TEXT } from "./integrity.mjs";
import { canonicalizeManifest, manifestFiles } from "./manifest.mjs";
import { importManifestsFromDisk } from "./server.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hex = (value) => Buffer.from(value, "hex");

function withDatabase(adminUrl, name) {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Each case gets a fresh copy of the baseline (database cloned from a template, folder copied),
 * applies `attack`, then runs the integrity check. `expect` is the result the target step should
 * get; `outcome` "prevented" means the attack itself was refused.
 */
function cases(target, other) {
  // With several files the attack hits the last one, so the check must look at every file.
  const victim = manifestFiles(target.manifest).at(-1);
  const substitute = manifestFiles(other.manifest).find((file) => file.fileHash !== victim.fileHash);
  const blob = (dir) => join(dir, "blobs", victim.fileHash);
  const diskManifest = (dir) => join(dir, "manifests", target.hash);
  const edited = { ...target.manifest, submittedBy: target.manifest.submittedBy === "manager" ? "applicant" : "manager" };
  return [
    { id: "T1", attack: "Flip one byte of the evidence file", layer: "File store", expect: "file_mismatch",
      apply: async ({ dir }) => { const bytes = await readFile(blob(dir)); bytes[0] ^= 0x01; await writeFile(blob(dir), bytes); } },
    { id: "T2", attack: "Replace the evidence file with another document", layer: "File store", expect: "file_mismatch",
      apply: async ({ dir }) => {
        // When two steps used the same file, "the other step's file" is byte-identical, which is no
        // tampering at all; substitute a genuinely different document instead.
        const replacement = substitute
          ? await readFile(join(dir, "blobs", substitute.fileHash))
          : Buffer.from(`A different document substituted for the step ${target.step} evidence.\n`);
        await writeFile(blob(dir), replacement);
      } },
    { id: "T3", attack: "Delete the evidence file", layer: "File store", expect: "file_missing",
      apply: async ({ dir }) => unlink(blob(dir)) },
    { id: "T4", attack: "Edit the manifest in the database (submittedBy)", layer: "Database", expect: "prevented",
      apply: async ({ db }) => db.pool.query("UPDATE evidence_manifests SET canonical_bytes = $1 WHERE manifest_hash = $2",
        [Buffer.from(canonicalizeManifest(edited)), hex(target.hash)]) },
    { id: "T5", attack: "Insider drops the hash constraint, then edits the manifest", layer: "Database (admin)", expect: "manifest_mismatch",
      apply: async ({ db }) => {
        const { rows } = await db.pool.query("SELECT conname FROM pg_constraint WHERE conrelid = 'evidence_manifests'::regclass AND pg_get_constraintdef(oid) ILIKE '%sha256%'");
        for (const row of rows) await db.pool.query(`ALTER TABLE evidence_manifests DROP CONSTRAINT ${row.conname}`);
        await db.pool.query("UPDATE evidence_manifests SET canonical_bytes = $1, manifest_json = $2 WHERE manifest_hash = $3",
          [Buffer.from(canonicalizeManifest(edited)), edited, hex(target.hash)]);
      } },
    { id: "T6", attack: "Delete the manifest (database row and disk copy)", layer: "Database + file store", expect: "manifest_missing",
      apply: async ({ db, dir }) => { await db.pool.query("DELETE FROM evidence_manifests WHERE manifest_hash = $1", [hex(target.hash)]); await unlink(diskManifest(dir)).catch(() => undefined); } },
    { id: "T7", attack: "Edit only the disk copy of the manifest", layer: "File store", expect: "verified_with_note",
      apply: async ({ dir }) => writeFile(diskManifest(dir), canonicalizeManifest(edited)) },
    { id: "T8", attack: "Point the step at another step's evidence in the database", layer: "Database", expect: "database_mismatch",
      apply: async ({ db, network, policyId }) => db.pool.query("UPDATE transitions SET evidence_hash = $1 WHERE network = $2 AND policy_id = $3 AND step = $4",
        [hex(other.hash), network, policyId, target.step]) },
    { id: "T9", attack: "Forge a consistent file + manifest and point the database at it", layer: "Database + file store", expect: "database_mismatch",
      apply: async ({ db, dir, network, policyId }) => {
        const forgedFile = Buffer.from(`forged evidence for step ${target.step}`);
        const forgedEntry = { ...victim, fileHash: sha256(forgedFile), fileSize: forgedFile.length };
        const forged = target.manifest.schemaVersion === 1 ? { ...target.manifest, ...forgedEntry }
          : { ...target.manifest, files: target.manifest.files.map((file) => (file === victim ? forgedEntry : file)) };
        const bytes = Buffer.from(canonicalizeManifest(forged));
        await writeFile(join(dir, "blobs", forgedEntry.fileHash), forgedFile);
        await db.insertManifest({ manifestHash: sha256(bytes), canonicalBytes: bytes, manifest: forged });
        await db.pool.query("UPDATE transitions SET evidence_hash = $1 WHERE network = $2 AND policy_id = $3 AND step = $4",
          [hex(sha256(bytes)), network, policyId, target.step]);
      } },
    { id: "T10", attack: "Delete the step from the database", layer: "Database", expect: "database_mismatch",
      apply: async ({ db, network, policyId }) => db.pool.query("DELETE FROM transitions WHERE network = $1 AND policy_id = $2 AND step = $3", [network, policyId, target.step]) },
    ...(manifestFiles(target.manifest).length < 2 ? [] : [
      { id: "T11", attack: "Remove one of several files from the manifest in the database and on disk", layer: "Database (admin) + file store", expect: "manifest_mismatch",
        apply: async ({ db, dir }) => {
          const shorter = { ...target.manifest, files: target.manifest.files.slice(0, -1) };
          const { rows } = await db.pool.query("SELECT conname FROM pg_constraint WHERE conrelid = 'evidence_manifests'::regclass AND pg_get_constraintdef(oid) ILIKE '%sha256%'");
          for (const row of rows) await db.pool.query(`ALTER TABLE evidence_manifests DROP CONSTRAINT ${row.conname}`);
          await db.pool.query("UPDATE evidence_manifests SET canonical_bytes = $1, manifest_json = $2 WHERE manifest_hash = $3",
            [Buffer.from(canonicalizeManifest(shorter)), shorter, hex(target.hash)]);
          await db.pool.query("DELETE FROM evidence_manifest_files WHERE manifest_hash = $1 AND file_hash = $2", [hex(target.hash), hex(victim.fileHash)]);
          await writeFile(diskManifest(dir), canonicalizeManifest(shorter));
          await unlink(blob(dir));
        } },
    ]),
  ];
}

export async function runTamperExperiment({ adminUrl, sourceDataDir, source, network = "preview", policyId, log = () => undefined }) {
  const runId = randomBytes(4).toString("hex");
  const work = await mkdtemp(join(tmpdir(), "tamper-"));
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const created = [];
  const createDb = async (name, template) => {
    await admin.query(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ""}`);
    created.push(name);
    return createDatabase(withDatabase(adminUrl, name));
  };

  try {
    // Baseline: real evidence + a fresh chain read, which must verify cleanly.
    const baseDir = join(work, "baseline");
    await cp(sourceDataDir, baseDir, { recursive: true });
    const baseName = `tamper_${runId}_base`;
    const base = await createDb(baseName);
    await base.migrate();
    await importManifestsFromDisk(base, baseDir);
    await syncProcess({ db: base, source, network, policyId });
    const baseline = await checkProcess({ db: base, dataDir: baseDir, source, network, policyId, record: false });
    const verified = baseline.results.filter((item) => item.status === "verified");
    await base.close();
    log(`Baseline: ${verified.length}/${baseline.results.length} commitments verified.`);
    if (verified.length < 2 || verified.length !== baseline.results.length) {
      throw new Error(`The baseline must verify cleanly with at least two evidence steps (got ${verified.length}/${baseline.results.length}): ${baseline.results.filter((item) => item.status !== "verified").map((item) => `step ${item.step} ${item.status}`).join(", ")}`);
    }
    const describe = async (item) => ({ step: item.step, hash: item.onChainHash,
      manifest: JSON.parse((await readFile(join(baseDir, "manifests", item.onChainHash))).toString("utf8")) });
    const described = await Promise.all(verified.map(describe));
    // Prefer a target with several files, and another step whose file differs (users often re-upload one file).
    const target = described.find((item) => manifestFiles(item.manifest).length > 1) ?? described[0];
    const others = described.filter((item) => item !== target);
    const targetHash = manifestFiles(target.manifest).at(-1).fileHash;
    const other = others.find((item) => manifestFiles(item.manifest).every((file) => file.fileHash !== targetHash)) ?? others[0];

    const rows = [];
    for (const [index, testCase] of cases(target, other).entries()) {
      const dir = join(work, testCase.id);
      await cp(baseDir, dir, { recursive: true });
      const db = await createDb(`tamper_${runId}_${index + 1}`, baseName);
      let observed;
      let detail;
      try {
        try {
          await testCase.apply({ db, dir, network, policyId });
        } catch (error) {
          observed = "prevented";
          detail = `Refused: ${error.message}`;
        }
        if (!observed) {
          const report = await checkProcess({ db, dataDir: dir, source, network, policyId, record: false });
          const hit = report.results.find((item) => item.step === target.step) ?? { status: "verified", detail: "no result for the step" };
          observed = hit.status === "verified" && /note:/.test(hit.detail) ? "verified_with_note" : hit.status;
          detail = hit.detail;
          const collateral = report.results.filter((item) => item.step !== target.step && item.status !== "verified");
          if (collateral.length) detail += ` Other steps: ${collateral.map((item) => `${item.step} ${item.status}`).join(", ")}.`;
        }
      } finally {
        await db.close();
      }
      const outcome = observed === testCase.expect
        ? (observed === "prevented" ? "Prevented" : observed === "verified_with_note" ? "Contained" : "Detected")
        : observed === "verified" ? "MISSED" : "Detected (other result)";
      rows.push({ ...testCase, observed, detail, outcome });
      log(`${testCase.id} ${testCase.attack}: ${outcome} (${observed})`);
    }
    return { policyId, network, ranAt: new Date().toISOString(), target: { step: target.step, taskId: target.manifest.taskId, file: manifestFiles(target.manifest).map((file) => file.fileName).join(", ") },
      baseline: { commitments: baseline.results.length, verified: verified.length, transitions: baseline.transitions }, rows };
  } finally {
    for (const name of created.reverse()) await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => undefined);
    await admin.end();
    await rm(work, { recursive: true, force: true });
  }
}

const OBSERVED_TEXT = { ...RESULT_TEXT, prevented: "Refused by the database", verified_with_note: "Served copy intact; altered disk copy reported" };

export function tamperReportMarkdown(result) {
  const missed = result.rows.filter((row) => row.outcome === "MISSED").length;
  return [
    `# Tamper experiment: process ${result.policyId}`,
    "",
    `Run ${result.ranAt} on ${result.network}. Each attack was applied to a fresh copy of the real evidence and database (the live data was not touched), then the integrity check re-read the chain and re-hashed everything.`,
    "",
    `- Baseline: ${result.baseline.verified}/${result.baseline.commitments} evidence commitments verified, ${result.baseline.transitions} transitions on chain.`,
    `- Target: step ${result.target.step} (${result.target.taskId}, ${result.target.file}).`,
    `- Result: ${result.rows.length - missed}/${result.rows.length} attacks detected, prevented or contained; ${missed} missed.`,
    "",
    "| Case | Attack | Layer | Expected | Observed | Outcome |",
    "|---|---|---|---|---|---|",
    ...result.rows.map((row) => `| ${row.id} | ${row.attack} | ${row.layer} | ${OBSERVED_TEXT[row.expect] ?? row.expect} | ${OBSERVED_TEXT[row.observed] ?? row.observed} | ${row.outcome} |`),
    "",
    "## Details",
    "",
    ...result.rows.map((row) => `- **${row.id}**: ${row.detail}`),
    "",
  ].join("\n");
}
