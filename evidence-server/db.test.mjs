// Runs against a real PostgreSQL when TEST_DATABASE_URL is set (an admin URL; each run creates
// and drops its own database). Skipped otherwise. Example:
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npm test
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "./db.mjs";
import { buildSync, readProcess, syncProcess } from "./chain-sync.mjs";
import { processIdFor, UNKNOWN_VALIDATOR_WARNING } from "./validator-check.mjs";
import { canonicalizeManifest, createEvidenceServer, importManifestsFromDisk } from "./server.mjs";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const sha = (value) => createHash("sha256").update(value).digest("hex");

const POLICY = "ab".repeat(28);
const TOKEN = "50524f43455353";
const INSTANCE = "11".repeat(32);
const MODEL = "22".repeat(32);
const ROLES = ["01", "02", "03", "04"].map((byte) => byte.repeat(28));
const STATE_INDEX = { draft: 0, submitted: 1, under_review: 2, revision_requested: 3, approved: 4, archived: 5, rejected: 6 };
const DEPOSITOR = "05".repeat(28);

/** Plutus Data CBOR of the process datum, in the validator's field order. */
function datumCbor(state, step, evidence = "", depositor = "") {
  const int = step < 24 ? step.toString(16).padStart(2, "0") : `18${step.toString(16).padStart(2, "0")}`;
  return `d8799f5820${INSTANCE}5820${MODEL}d87${(9 + STATE_INDEX[state]).toString(16)}80${int}`
    + ROLES.map((role) => `581c${role}`).join("") + (evidence ? `5820${evidence}` : "40") + (depositor ? `581c${depositor}` : "") + "ff";
}

function tx(hash, height, state, step, evidence, { policy = POLICY, depositor } = {}) {
  return {
    tx_hash: hash, block_height: height, tx_timestamp: 1_800_000_000 + height, fee: "317365",
    outputs: [
      { tx_index: 1, asset_list: [], inline_datum: null },
      { tx_index: 0, payment_addr: { bech32: "addr_test1wscript" }, value: "3000000",
        asset_list: [{ policy_id: policy, asset_name: TOKEN, quantity: "1" }], inline_datum: { bytes: datumCbor(state, step, evidence, depositor) } },
    ],
  };
}

/** The closing transaction: spends the last state, burns the token, pays the deposit back. */
const closingTx = (hash, height, last) => ({
  tx_hash: hash, block_height: height, tx_timestamp: 1_800_000_000 + height, fee: "250000",
  inputs: [{ ...last.outputs[1], tx_hash: last.tx_hash }],
  outputs: [{ tx_index: 0, payment_addr: { bech32: "addr_test1wallet" }, value: "3000000", asset_list: [], inline_datum: null }],
});

function manifestFor(file, step, taskId, submittedBy = "applicant") {
  return {
    schemaVersion: 1, processInstanceId: INSTANCE, stepNumber: step, taskId, fileName: `${taskId}.txt`,
    mediaType: "text/plain", fileSize: Buffer.byteLength(file), fileHash: sha(file),
    createdAt: "2026-12-17T18:00:00.000Z", submittedBy,
  };
}

describe("readProcess: is it our validator?", () => {
  const seed = { tx_hash: "d1".repeat(32), tx_index: 3 };
  const other = { tx_hash: "d2".repeat(32), tx_index: 0 };
  const steps = (policy, depositor) => [
    { ...tx("aa".repeat(32), 10, "draft", 0, undefined, { policy, depositor }), inputs: [other, seed] },
    tx("bb".repeat(32), 11, "submitted", 1, "33".repeat(32), { policy, depositor }),
  ];

  it("recognises both contract versions from the seed the creation spent", () => {
    for (const [version, depositor] of [["v1", undefined], ["v2", DEPOSITOR]]) {
      const policy = processIdFor(version, seed.tx_hash, seed.tx_index);
      const result = readProcess(steps(policy, depositor), policy);
      expect(result.process.validator).toBe(version);
      expect(result.warnings).toEqual([]);
    }
  });

  it("flags a copycat whose steps look right but whose token comes from another script", () => {
    const result = readProcess(steps(POLICY, DEPOSITOR), POLICY);
    expect(result.process).toMatchObject({ currentState: "submitted", validator: "unknown" });
    expect(result.warnings).toEqual([UNKNOWN_VALIDATOR_WARNING]);
  });

  it("flags a process whose creation is missing from the chain response", () => {
    const policy = processIdFor("v2", seed.tx_hash, seed.tx_index);
    expect(readProcess(steps(policy, DEPOSITOR).slice(1), policy).process.validator).toBe("unknown");
  });
});

describe("buildSync (pure)", () => {
  it("rebuilds transitions, roles and evidence from token outputs", () => {
    const evidence = "33".repeat(32);
    const result = buildSync([tx("bb".repeat(32), 11, "submitted", 1, evidence), tx("aa".repeat(32), 10, "draft", 0)], POLICY);
    expect(result.warnings).toEqual([]);
    expect(result.process).toMatchObject({ instanceId: INSTANCE, currentState: "submitted", currentStep: 1, creationTxHash: "aa".repeat(32) });
    expect(result.transitions.map((t) => [t.step, t.taskId, t.role, t.evidenceHash])).toEqual([
      [0, "create_process", "applicant", null], [1, "submit_document", "applicant", evidence]]);
    expect(result.transitions[1].signerKeyHash).toBe(ROLES[0]);
  });

  it("warns about gaps and illegal moves instead of hiding them", () => {
    const result = buildSync([tx("aa".repeat(32), 10, "draft", 0), tx("cc".repeat(32), 12, "approved", 2, "33".repeat(32))], POLICY);
    expect(result.warnings.join(" ")).toMatch(/missing/);
    expect(result.warnings.join(" ")).toMatch(/not in the process model/);
  });

  it("reads the current contract: depositor, two signers, rejection and closing", () => {
    const v2 = { depositor: DEPOSITOR };
    const end = tx("a3".repeat(32), 13, "rejected", 3, "33".repeat(32), v2);
    const chain = [tx("a0".repeat(32), 10, "draft", 0, undefined, v2), tx("a1".repeat(32), 11, "submitted", 1, "33".repeat(32), v2), tx("a2".repeat(32), 12, "under_review", 2, undefined, v2), end];
    expect(buildSync(chain, POLICY).process).toMatchObject({ currentState: "rejected", status: "finished", depositor: DEPOSITOR, closedTxHash: null });
    const result = buildSync([...chain, closingTx("a4".repeat(32), 14, end)], POLICY);
    expect(result.warnings).toEqual([]);
    expect(result.process).toMatchObject({ status: "closed", currentStep: 3, closedTxHash: "a4".repeat(32), currentTxHash: "a4".repeat(32) });
    expect(result.transitions.map((t) => [t.step, t.taskId, t.role, t.signers])).toEqual([
      [0, "create_process", "depositor", ["depositor"]], [1, "submit_document", "applicant", ["applicant"]], [2, "start_review", "reviewer", ["reviewer"]],
      [3, "reject_document", "reviewer", ["reviewer", "manager"]], [4, "close_process", "depositor", ["depositor"]]]);
    expect(result.transitions[0].signerKeyHash).toBe(DEPOSITOR);
  });

  it("ignores unconfirmed transactions", () => {
    expect(() => buildSync([{ ...tx("aa".repeat(32), 10, "draft", 0), block_height: null }], POLICY)).toThrow(/No confirmed/);
  });
});

describe.skipIf(!ADMIN_URL)("PostgreSQL evidence database", () => {
  const dbName = `evidence_test_${randomBytes(4).toString("hex")}`;
  let admin;
  let db;
  let server;
  let base;
  let dataDir;
  const evidence1 = "signed proposal v1";
  const evidence3 = "reviewer comments";
  const m1 = manifestFor(evidence1, 1, "submit_document");
  const m3 = manifestFor(evidence3, 3, "request_revision", "reviewer");
  const h1 = sha(canonicalizeManifest(m1));
  const h3 = sha(canonicalizeManifest(m3));
  const chain = [
    tx("a0".repeat(32), 10, "draft", 0),
    tx("a1".repeat(32), 11, "submitted", 1, h1),
    tx("a2".repeat(32), 12, "under_review", 2),
    tx("a3".repeat(32), 13, "revision_requested", 3, h3),
  ];
  const koios = { assetTxs: async () => chain.map((t) => ({ tx_hash: t.tx_hash })), txInfo: async (hashes) => chain.filter((t) => hashes.includes(t.tx_hash)) };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    db = createDatabase(url.toString());
    dataDir = await mkdtemp(join(tmpdir(), "evidence-db-"));
    server = createEvidenceServer({ dataDir, db, koios, syncProcess });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await db?.close();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  const put = (path, body) => fetch(`${base}/${path}`, { method: "PUT", body });
  const post = (path, body) => fetch(`${base}/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });

  it("applies migrations once", async () => {
    expect(await db.migrate()).toEqual(["001_init.sql", "002_models_and_checks.sql", "003_rollbacks_and_depth.sql", "004_files_closing_signers.sql", "005_validator.sql", "006_cancel.sql"]);
    expect(await db.migrate()).toEqual([]);
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ ok: true, database: "connected" });
  });

  it("refuses a manifest before its file, and non-canonical manifests", async () => {
    expect((await put(`manifests/${h1}`, canonicalizeManifest(m1))).status).toBe(409);
    expect((await put(`blobs/${sha(evidence1)}`, evidence1)).status).toBe(201);
    const pretty = JSON.stringify(m1, null, 2);
    expect((await put(`manifests/${sha(pretty)}`, pretty)).status).toBe(400);
  });

  it("stores manifests and file metadata", async () => {
    expect((await put(`manifests/${h1}`, canonicalizeManifest(m1))).status).toBe(201);
    expect((await put(`manifests/${h1}`, canonicalizeManifest(m1))).status).toBe(201); // idempotent
    const { rows } = await db.pool.query("SELECT m.status, m.task_id, f.file_name, encode(f.file_hash,'hex') AS file FROM evidence_manifests m JOIN evidence_manifest_files f USING (manifest_hash)");
    expect(rows).toEqual([{ status: "stored", task_id: "submit_document", file_name: "submit_document.txt", file: sha(evidence1) }]);
    expect(await (await fetch(`${base}/manifests/${h1}`)).text()).toBe(canonicalizeManifest(m1));
  });

  it("the database refuses a manifest whose bytes do not hash to its key", async () => {
    await expect(db.pool.query(
      "INSERT INTO evidence_manifests (manifest_hash, canonical_bytes, manifest_json, schema_version, instance_id, step_number, task_id, submitted_by) VALUES ($1, $2, '{}', 1, 'x', 1, 't', 'a')",
      [Buffer.from("00".repeat(32), "hex"), Buffer.from("other")],
    )).rejects.toThrow(/check constraint/);
  });

  it("syncs the process from the chain and confirms committed manifests", async () => {
    const response = await post(`processes/${POLICY}/sync`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ transitions: 4, manifestsConfirmed: 1, currentState: "revision_requested", validator: "unknown", warnings: [UNKNOWN_VALIDATOR_WARNING] });

    const process = await (await fetch(`${base}/processes/${POLICY}`)).json();
    expect(process).toMatchObject({ instanceId: INSTANCE, currentStep: 3, status: "active", creationTxHash: "a0".repeat(32) });
    expect(process.transitions.map((t) => t.taskId)).toEqual(["create_process", "submit_document", "start_review", "request_revision"]);
    expect(process.transitions[1].evidence).toMatchObject({ stored: true, status: "confirmed", files: [{ fileName: "submit_document.txt", fileHash: sha(evidence1), byteLength: evidence1.length }] });
    // Step 3 commits to evidence the store never received: reported, not hidden.
    expect(process.transitions[3].evidence).toMatchObject({ stored: false, status: null });

    const audit = (await db.pool.query("SELECT step, manifest_stored FROM evidence_audit ORDER BY step")).rows;
    expect(audit).toEqual([{ step: 1, manifest_stored: true }, { step: 3, manifest_stored: false }]);
  });

  it("re-syncing is idempotent and picks up late evidence", async () => {
    await put(`blobs/${sha(evidence3)}`, evidence3);
    await put(`manifests/${h3}`, canonicalizeManifest(m3));
    expect(await (await post(`processes/${POLICY}/sync`)).json()).toMatchObject({ transitions: 4, manifestsConfirmed: 2 });
    expect((await db.pool.query("SELECT count(*)::int AS n FROM transitions")).rows[0].n).toBe(4);
    const process = await (await fetch(`${base}/processes/${POLICY}`)).json();
    expect(process.transitions[3].evidence.status).toBe("confirmed");
  });

  it("does not confirm a manifest bound to a different step", async () => {
    const wrong = manifestFor(evidence1, 2, "submit_document");
    const hash = sha(canonicalizeManifest(wrong));
    await put(`manifests/${hash}`, canonicalizeManifest(wrong));
    chain.push(tx("a4".repeat(32), 14, "submitted", 4, hash)); // resubmit pointing at a step-2 manifest
    await post(`processes/${POLICY}/sync`);
    const { rows } = await db.pool.query("SELECT status FROM evidence_manifests WHERE manifest_hash = $1", [Buffer.from(hash, "hex")]);
    expect(rows[0].status).toBe("stored");
  });

  it("records verification runs and shows the latest per transition", async () => {
    const ok = await post("verifications", { txHash: "a1".repeat(32), onChainHash: h1, recomputedManifestHash: h1, recomputedFileHash: sha(evidence1), result: "verified", source: "test" });
    expect(ok.status).toBe(201);
    await post("verifications", { txHash: "a1".repeat(32), onChainHash: h1, recomputedManifestHash: h1, recomputedFileHash: "00".repeat(32), result: "file_mismatch", source: "test" });
    expect((await post("verifications", { txHash: "a1".repeat(32), onChainHash: h1, result: "looks fine" })).status).toBe(400);
    const process = await (await fetch(`${base}/processes/${POLICY}`)).json();
    expect(process.transitions[1].lastCheck.result).toBe("file_mismatch");
    expect((await (await fetch(`${base}/processes`)).json()).processes).toHaveLength(1);
  });

  it("lists every process with the figures the dashboard shows", async () => {
    const [row] = (await (await fetch(`${base}/processes`)).json()).processes;
    expect(row).toMatchObject({ policyId: POLICY, instanceId: INSTANCE, currentState: "submitted", currentStep: 4, status: "active",
      currentTxHash: "a4".repeat(32), orphaned: 0, feesLovelace: String(5 * 317365),
      // Steps 1, 3 and 4 commit evidence; only step 1 has been checked, and its latest check failed.
      evidence: { commitments: 3, verified: 0, failed: 1 } });
    expect(new Date(row.startedAt).getTime()).toBe((1_800_000_000 + 10) * 1000);
    expect(new Date(row.lastActivity).getTime()).toBe((1_800_000_000 + 14) * 1000);
    expect(row.roles).toBeTruthy();
  });

  it("marks never-committed manifests as orphaned after the grace period", async () => {
    await db.pool.query("UPDATE evidence_manifests SET created_at = now() - interval '2 days' WHERE status = 'stored'");
    expect(await db.markOrphans(24)).toBe(1);
  });

  it("imports manifests that were on disk before the database existed", async () => {
    await db.pool.query("DELETE FROM evidence_manifests WHERE status = 'orphaned'");
    expect(await importManifestsFromDisk(db, dataDir)).toBe(1);
    expect(await importManifestsFromDisk(db, dataDir)).toBe(0);
  });

  it("reports each transition's depth against the tip seen at sync", async () => {
    koios.tip = async () => ({ height: 14 });
    koios.securityParam = async () => 3;
    const result = await (await post(`processes/${POLICY}/sync`)).json();
    expect(result).toMatchObject({ tipHeight: 14, securityParam: 3, latest: { depth: 1, confirmation: "included" } });
    const process = await (await fetch(`${base}/processes/${POLICY}`)).json();
    expect(process.transitions.map((t) => [t.step, t.depth, t.confirmation])).toEqual([
      [0, 5, "immutable"], [1, 4, "immutable"], [2, 3, "included"], [3, 2, "included"], [4, 1, "included"]]);
  });

  it("follows a rollback: a replaced step and a vanished step are orphaned, their evidence unconfirmed", async () => {
    // Fork at height 13: step 3 is now another transaction (same evidence), and step 4 is gone.
    chain.splice(3, 2, tx("b3".repeat(32), 13, "revision_requested", 3, h3));
    koios.tip = async () => ({ height: 13 });
    const result = await (await post(`processes/${POLICY}/sync`)).json();
    expect(result).toMatchObject({ transitions: 4, currentStep: 3, currentState: "revision_requested" });
    expect(result.orphaned).toEqual([
      { txHash: "a3".repeat(32), step: 3, reason: "replaced", replacedBy: "b3".repeat(32) },
      { txHash: "a4".repeat(32), step: 4, reason: "no_longer_on_chain", replacedBy: null },
    ]);
    const confirmedBy = async (hash) => (await db.pool.query("SELECT status, confirmed_tx_hash FROM evidence_manifests WHERE manifest_hash = $1", [Buffer.from(hash, "hex")])).rows[0];
    expect(await confirmedBy(h3)).toEqual({ status: "confirmed", confirmed_tx_hash: "b3".repeat(32) });
    const process = await (await fetch(`${base}/processes/${POLICY}`)).json();
    expect(process.transitions.map((t) => t.txHash)).toEqual(["a0", "a1", "a2", "b3"].map((b) => b.repeat(32)));
    expect(process.orphaned.map((o) => [o.step, o.reason])).toEqual([[3, "replaced"], [4, "no_longer_on_chain"]]);

    // A deeper rollback removes step 3 altogether: its evidence goes back to stored.
    chain.splice(3, 1);
    koios.tip = async () => ({ height: 12 });
    const deeper = await (await post(`processes/${POLICY}/sync`)).json();
    expect(deeper).toMatchObject({ transitions: 3, currentStep: 2, currentState: "under_review" });
    expect(deeper.orphaned).toEqual([{ txHash: "b3".repeat(32), step: 3, reason: "no_longer_on_chain", replacedBy: null }]);
    expect(await confirmedBy(h3)).toEqual({ status: "stored", confirmed_tx_hash: null });
    expect((await db.pool.query("SELECT count(*)::int AS n FROM orphaned_transitions")).rows[0].n).toBe(3);

    // Re-syncing the same chain orphans nothing more (idempotent).
    expect((await (await post(`processes/${POLICY}/sync`)).json()).orphaned).toEqual([]);
  });

  it("stores several files per step, both signers and the closing, and undoes a rolled-back closing", async () => {
    const seed = { tx_hash: "d0".repeat(32), tx_index: 1 };
    const policy = processIdFor("v2", seed.tx_hash, seed.tx_index);
    const instance = "77".repeat(32);
    const own = (item) => JSON.parse(JSON.stringify(item).replaceAll(INSTANCE, instance));
    const contents = ["report", "photo bytes", "a,b\n1,2\n"];
    const manifest = { schemaVersion: 2, processInstanceId: instance, stepNumber: 3, taskId: "reject_document", submittedBy: "reviewer", createdAt: "2026-12-28T09:00:00.000Z",
      files: contents.map((content, i) => ({ fileName: `file-${i}`, mediaType: "text/plain", fileSize: Buffer.byteLength(content), fileHash: sha(content) })) };
    const text = canonicalizeManifest(manifest);
    for (const content of contents.slice(0, 2)) await put(`blobs/${sha(content)}`, content);
    const early = await put(`manifests/${sha(text)}`, text);
    expect([early.status, (await early.json()).error]).toEqual([409, expect.stringContaining("file-2")]); // one file is still missing
    await put(`blobs/${sha(contents[2])}`, contents[2]);
    expect((await put(`manifests/${sha(text)}`, text)).status).toBe(201);

    const v2 = { policy, depositor: DEPOSITOR };
    const end = own(tx("c3".repeat(32), 23, "rejected", 3, sha(text), v2));
    const steps = [{ ...own(tx("c0".repeat(32), 20, "draft", 0, undefined, v2)), inputs: [seed] }, own(tx("c1".repeat(32), 21, "submitted", 1, "33".repeat(32), v2)), own(tx("c2".repeat(32), 22, "under_review", 2, undefined, v2)), end];
    let current = [...steps, closingTx("c4".repeat(32), 24, end)];
    const source = { assetTxs: async () => current.map((t) => ({ tx_hash: t.tx_hash })), txInfo: async () => current };
    expect(await syncProcess({ db, source, network: "preview", policyId: policy })).toMatchObject({ transitions: 5, manifestsConfirmed: 1, warnings: [] });
    const process = await (await fetch(`${base}/processes/${policy}`)).json();
    expect(process).toMatchObject({ status: "closed", depositor: DEPOSITOR, closedTxHash: "c4".repeat(32), currentStep: 3 });
    expect(process.transitions[3]).toMatchObject({ signers: ["reviewer", "manager"], evidence: { status: "confirmed", files: manifest.files.map(({ fileName, fileHash }) => ({ fileName, fileHash })) } });
    expect(process.transitions[4]).toMatchObject({ step: 4, taskId: "close_process", evidence: null });
    expect((await db.pool.query("SELECT file_count::int, file_names FROM evidence_audit WHERE policy_id = $1 AND step = 3", [policy])).rows).toEqual([{ file_count: 3, file_names: ["file-0", "file-1", "file-2"] }]);
    expect((await db.listProcesses("preview")).find((row) => row.policyId === policy)).toMatchObject({ status: "closed", closable: true, validator: "v2" });
    expect((await db.listProcesses("preview")).find((row) => row.policyId === POLICY)).toMatchObject({ status: "active", closable: false, validator: "unknown" });

    // The same process ended early instead: under review, with no end state.
    current = [...steps.slice(0, 3), closingTx("c5".repeat(32), 25, steps[2])];
    await syncProcess({ db, source, network: "preview", policyId: policy });
    const cancelled = await db.getProcess("preview", policy);
    expect(cancelled).toMatchObject({ status: "cancelled", currentState: "under_review", closedTxHash: "c5".repeat(32), warnings: [] });
    expect(cancelled.transitions.at(-1)).toMatchObject({ step: 3, taskId: "cancel_process", signers: ["depositor", "manager"] });
    current = [...steps, closingTx("c4".repeat(32), 24, end)];
    await syncProcess({ db, source, network: "preview", policyId: policy });

    current = steps; // the block with the closing was rolled back
    expect((await syncProcess({ db, source, network: "preview", policyId: policy })).orphaned).toEqual([{ txHash: "c4".repeat(32), step: 4, reason: "no_longer_on_chain", replacedBy: null }]);
    expect(await db.getProcess("preview", policy)).toMatchObject({ status: "finished", closedTxHash: null, currentTxHash: "c3".repeat(32) });
  });
});
