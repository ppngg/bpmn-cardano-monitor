// Integrity check and tamper experiment against a real PostgreSQL (TEST_DATABASE_URL, admin URL).
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase } from "./db.mjs";
import { createYaciClient, syncProcess } from "./chain-sync.mjs";
import { checkCommitment, checkProcess, integrityReportMarkdown } from "./integrity.mjs";
import { canonicalizeManifest } from "./manifest.mjs";
import { importManifestsFromDisk } from "./server.mjs";
import { runTamperExperiment, tamperReportMarkdown } from "./tamper-experiment.mjs";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const sha = (value) => createHash("sha256").update(value).digest("hex");
const POLICY = "cd".repeat(28);
const TOKEN = "50524f43455353";
const INSTANCE = "44".repeat(32);
const ROLES = ["01", "02", "03", "04"].map((byte) => byte.repeat(28));
const STATE_INDEX = { draft: 0, submitted: 1, under_review: 2, revision_requested: 3, approved: 4, archived: 5 };

function datumCbor(state, step, evidence = "") {
  return `d8799f5820${INSTANCE}5820${"22".repeat(32)}d87${(9 + STATE_INDEX[state]).toString(16)}80${step.toString(16).padStart(2, "0")}`
    + ROLES.map((role) => `581c${role}`).join("") + (evidence ? `5820${evidence}` : "40") + "ff";
}
const tx = (hash, height, state, step, evidence) => ({
  tx_hash: hash, block_height: height, tx_timestamp: 1_800_000_000 + height, fee: "300000",
  outputs: [{ tx_index: 0, payment_addr: { bech32: "addr_test1wscript" }, value: "3000000",
    asset_list: [{ policy_id: POLICY, asset_name: TOKEN, quantity: "1" }], inline_datum: { bytes: datumCbor(state, step, evidence) } }],
});

// Steps 1 and 3 share one file, as in the live Preview run, so T2 must not pick step 3's file
// as "another document". With sameFile every step uses that one file.
async function seedEvidence(dir, { sameFile = false, severalFiles = false } = {}) {
  const files = { 1: ["submit_document", "proposal.pdf", "proposal v1"], 3: ["request_revision", "proposal.pdf", "proposal v1"], 4: ["resubmit_document", "proposal-v2.pdf", sameFile ? "proposal v1" : "proposal v2"] };
  const hashes = {};
  await mkdir(join(dir, "blobs"), { recursive: true });
  await mkdir(join(dir, "manifests"), { recursive: true });
  for (const [step, [taskId, fileName, content]] of Object.entries(files)) {
    const manifest = { schemaVersion: 1, processInstanceId: INSTANCE, stepNumber: Number(step), taskId, fileName, mediaType: "text/plain",
      fileSize: Buffer.byteLength(content), fileHash: sha(content), createdAt: "2026-12-17T18:00:00.000Z", submittedBy: taskId === "request_revision" ? "reviewer" : "applicant" };
    if (severalFiles && step === "1") {
      const { fileName: name, mediaType, fileSize, fileHash, ...binding } = manifest;
      const extra = "budget table";
      Object.assign(manifest, { schemaVersion: 2, files: [{ fileName: name, mediaType, fileSize, fileHash }, { fileName: "budget.txt", mediaType, fileSize: extra.length, fileHash: sha(extra) }] });
      for (const key of Object.keys(manifest)) if (!(key in binding) && key !== "files") delete manifest[key];
      await writeFile(join(dir, "blobs", sha(extra)), extra);
    }
    const bytes = canonicalizeManifest(manifest);
    hashes[step] = sha(bytes);
    await writeFile(join(dir, "blobs", sha(content)), content);
    await writeFile(join(dir, "manifests", hashes[step]), bytes);
  }
  return hashes;
}

function chainFor(hashes) {
  const chain = [tx("b0".repeat(32), 10, "draft", 0), tx("b1".repeat(32), 11, "submitted", 1, hashes[1]),
    tx("b2".repeat(32), 12, "under_review", 2), tx("b3".repeat(32), 13, "revision_requested", 3, hashes[3]),
    tx("b4".repeat(32), 14, "submitted", 4, hashes[4])];
  return { assetTxs: async () => chain.map((t) => ({ tx_hash: t.tx_hash })), txInfo: async (h) => chain.filter((t) => h.includes(t.tx_hash)) };
}

describe("several files and the archive record", () => {
  it("checks every file, and that the archive record lists all earlier evidence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "integrity-files-"));
    try {
      await mkdir(join(dir, "blobs"), { recursive: true });
      await mkdir(join(dir, "manifests"), { recursive: true });
      const history = [1, 3].map((step) => ({ step, evidenceHash: `${step}`.repeat(64), txHash: `a${step}`.repeat(32) }));
      const check = async (record, { damage } = {}) => {
        const contents = { "archive-record.json": JSON.stringify(record), "scan.txt": "signed copy" };
        const manifest = { schemaVersion: 2, processInstanceId: INSTANCE, stepNumber: 5, taskId: "archive_document", submittedBy: "archivist", createdAt: "2026-12-28T09:00:00.000Z",
          files: Object.entries(contents).map(([fileName, content]) => ({ fileName, mediaType: "text/plain", fileSize: Buffer.byteLength(content), fileHash: sha(content) })) };
        for (const [i, content] of Object.values(contents).entries()) await writeFile(join(dir, "blobs", manifest.files[i].fileHash), content);
        if (damage) await writeFile(join(dir, "blobs", manifest.files[1].fileHash), "other copy");
        const bytes = canonicalizeManifest(manifest);
        await writeFile(join(dir, "manifests", sha(bytes)), bytes);
        const transition = { step: 5, taskId: "archive_document", txHash: "a5".repeat(32), evidenceHash: sha(bytes) };
        return checkCommitment({ db: { getManifestBytes: async () => Buffer.from(bytes) }, dataDir: dir, network: "devkit", policyId: POLICY, instanceId: INSTANCE, transition,
          stored: { txHash: transition.txHash, evidenceHash: transition.evidenceHash }, history: [...history, transition] });
      };
      const record = { type: "archive-record", version: 1, evidence: history.map(({ step, evidenceHash, txHash }) => ({ step, manifestHash: evidenceHash, txHash })) };
      expect(await check(record)).toMatchObject({ status: "verified", detail: expect.stringContaining("All 2 files") });
      expect(await check({ ...record, evidence: record.evidence.slice(1) })).toMatchObject({ status: "archive_record_mismatch", detail: expect.stringContaining("Step 1 is missing") });
      expect(await check(record, { damage: true })).toMatchObject({ status: "file_mismatch", fileName: "scan.txt" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("role binding", () => {
  it("rejects a manifest that names another role than the task's", async () => {
    const dir = await mkdtemp(join(tmpdir(), "integrity-role-"));
    try {
      const content = "review notes";
      const manifest = { schemaVersion: 1, processInstanceId: INSTANCE, stepNumber: 3, taskId: "request_revision", fileName: "notes.txt", mediaType: "text/plain",
        fileSize: Buffer.byteLength(content), fileHash: sha(content), createdAt: "2026-12-17T18:00:00.000Z", submittedBy: "applicant" };
      const bytes = canonicalizeManifest(manifest);
      const hash = sha(bytes);
      await mkdir(join(dir, "blobs"), { recursive: true });
      await mkdir(join(dir, "manifests"), { recursive: true });
      await writeFile(join(dir, "blobs", manifest.fileHash), content);
      await writeFile(join(dir, "manifests", hash), bytes);
      const transition = { step: 3, taskId: "request_revision", txHash: "b3".repeat(32), evidenceHash: hash };
      const db = { getManifestBytes: async () => Buffer.from(bytes) };
      const result = await checkCommitment({ db, dataDir: dir, network: "devkit", policyId: POLICY, instanceId: INSTANCE, transition,
        stored: { txHash: transition.txHash, evidenceHash: hash } });
      expect(result.status).toBe("binding_mismatch");
      expect(result.detail).toContain("reviewer");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Yaci Store source", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("maps Yaci Store transactions to the rows the sync reads", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes("/assets/")) return Response.json([{ tx_hash: "aa".repeat(32) }]);
      if (url.includes("/txs/")) return Response.json({ hash: "aa".repeat(32), block_height: 7, fees: 305088,
        outputs: [{ output_index: 0, address: "addr_test1wscript", inline_datum: "d87980",
          amount: [{ unit: "lovelace", quantity: "3000000" }, { unit: `${POLICY}${TOKEN}`, quantity: "1" }] }] });
      if (url.includes("/blocks/7")) return Response.json({ time: 1_800_000_007 });
      return new Response("", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const yaci = createYaciClient("http://yaci.test/api/v1");
    expect(await yaci.assetTxs(POLICY)).toEqual([{ tx_hash: "aa".repeat(32) }]);
    const [row] = await yaci.txInfo(["aa".repeat(32)]);
    expect(row).toMatchObject({ tx_hash: "aa".repeat(32), block_height: 7, tx_timestamp: 1_800_000_007, fee: "305088" });
    expect(row.outputs[0]).toMatchObject({ tx_index: 0, value: "3000000", inline_datum: { bytes: "d87980" },
      asset_list: [{ policy_id: POLICY, asset_name: TOKEN, quantity: "1" }], payment_addr: { bech32: "addr_test1wscript" } });
    expect(fetchMock.mock.calls[0][0]).toBe(`http://yaci.test/api/v1/assets/${POLICY}${TOKEN}/transactions?count=100&page=1`);
  });
});

describe.skipIf(!ADMIN_URL)("integrity check and tamper experiment (PostgreSQL)", () => {
  const dbName = `integrity_test_${randomBytes(4).toString("hex")}`;
  let admin;
  let db;
  let dir;
  let hashes;
  let source;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    db = createDatabase(url.toString());
    await db.migrate();
    dir = await mkdtemp(join(tmpdir(), "integrity-"));
    hashes = await seedEvidence(dir);
    source = chainFor(hashes);
    await importManifestsFromDisk(db, dir);
    await syncProcess({ db, source, network: "devkit", policyId: POLICY });
  });

  afterAll(async () => {
    await db?.close();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("verifies every commitment and logs server runs", async () => {
    const report = await checkProcess({ db, dataDir: dir, source, network: "devkit", policyId: POLICY });
    expect(report).toMatchObject({ transitions: 5, commitments: 3, verified: 3, failed: 0 });
    expect(integrityReportMarkdown(report)).toMatch(/Verified: 3, failed: 0/);
    const { rows } = await db.pool.query("SELECT checked_by, result, step FROM verification_runs ORDER BY step");
    expect(rows).toEqual([1, 3, 4].map((step) => ({ checked_by: "server", result: "verified", step })));
  });

  it("catches a file altered after the sync", async () => {
    const manifest = JSON.parse(await readFile(join(dir, "manifests", hashes[3]), "utf8"));
    const original = await readFile(join(dir, "blobs", manifest.fileHash));
    await writeFile(join(dir, "blobs", manifest.fileHash), "please fix section 3");
    const report = await checkProcess({ db, dataDir: dir, source, network: "devkit", policyId: POLICY, record: false });
    expect(report.results.find((item) => item.step === 3).status).toBe("file_mismatch");
    await writeFile(join(dir, "blobs", manifest.fileHash), original);
  });

  it("runs all ten attacks on copies and misses none", async () => {
    const result = await runTamperExperiment({ adminUrl: ADMIN_URL, sourceDataDir: dir, source, network: "devkit", policyId: POLICY });
    const outcomes = Object.fromEntries(result.rows.map((row) => [row.id, `${row.outcome}:${row.observed}`]));
    expect(outcomes).toEqual({
      T1: "Detected:file_mismatch", T2: "Detected:file_mismatch", T3: "Detected:file_missing", T4: "Prevented:prevented",
      T5: "Detected:manifest_mismatch", T6: "Detected:manifest_missing", T7: "Contained:verified_with_note",
      T8: "Detected:database_mismatch", T9: "Detected:database_mismatch", T10: "Detected:database_mismatch",
    });
    expect(tamperReportMarkdown(result)).toMatch(/10\/10 attacks detected, prevented or contained; 0 missed/);
    // The source folder and database were not touched.
    const report = await checkProcess({ db, dataDir: dir, source, network: "devkit", policyId: POLICY, record: false });
    expect(report.failed).toBe(0);
    const leftovers = await admin.query("SELECT datname FROM pg_database WHERE datname LIKE 'tamper_%'");
    expect(leftovers.rows).toEqual([]);
  });

  it("still detects a replaced file when every step used the same file", async () => {
    const sameDir = await mkdtemp(join(tmpdir(), "integrity-same-"));
    try {
      const sameHashes = await seedEvidence(sameDir, { sameFile: true });
      const result = await runTamperExperiment({ adminUrl: ADMIN_URL, sourceDataDir: sameDir, source: chainFor(sameHashes), network: "devkit", policyId: POLICY });
      expect(result.rows.find((row) => row.id === "T2")).toMatchObject({ outcome: "Detected", observed: "file_mismatch" });
      expect(result.rows.filter((row) => row.outcome === "MISSED")).toEqual([]);
    } finally {
      await rm(sameDir, { recursive: true, force: true });
    }
  });

  it("runs all attacks on a step with several files, plus removing one of them", async () => {
    const manyDir = await mkdtemp(join(tmpdir(), "integrity-many-"));
    try {
      const manyHashes = await seedEvidence(manyDir, { severalFiles: true });
      const result = await runTamperExperiment({ adminUrl: ADMIN_URL, sourceDataDir: manyDir, source: chainFor(manyHashes), network: "devkit", policyId: POLICY });
      expect(result.target).toMatchObject({ step: 1, file: "proposal.pdf, budget.txt" });
      expect(result.rows).toHaveLength(11);
      expect(result.rows.filter((row) => row.observed !== row.expect)).toEqual([]);
    } finally {
      await rm(manyDir, { recursive: true, force: true });
    }
  });
});
