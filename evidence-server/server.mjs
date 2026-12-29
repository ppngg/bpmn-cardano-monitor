// Off-chain evidence store and process database API for the BPMN Cardano monitor.
//
//   npm run evidence:server          (Node 20+)
//
// Files are kept on disk under their SHA-256 hash. When DATABASE_URL is set, manifests,
// file metadata, synced processes/transitions and verification results go to PostgreSQL.
//
//   PUT  /blobs/<sha256>                raw evidence file bytes
//   GET  /blobs/<sha256>
//   PUT  /manifests/<sha256>            exact canonical manifest JSON (the on-chain commitment preimage)
//   GET  /manifests/<sha256>
//   GET/PUT/DELETE /pending/<network>/<policyId>   half-signed transaction of a two-person task
//   POST /timings                       times of one transaction, appended to timings.jsonl
//   GET  /processes                     database only: processes known to the database
//   GET  /processes/<policyId>          database only: process, model, transitions, evidence, last checks
//   POST /processes/<policyId>/sync     database only: re-read the process from the chain
//   POST /processes/<policyId>/check    database only: server integrity check (fresh chain read, re-hash, logged)
//   POST /verifications                 database only: record one browser integrity check
//
// Database routes take ?network=preview (Koios, default) or ?network=devkit (Yaci Store, YACI_STORE_URL).
//   GET  /health
//
// The server refuses any upload whose bytes do not hash to the key. It is still not the trust
// anchor: the monitor re-hashes everything it downloads and compares it with the hash on-chain.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalizeManifest, manifestFiles, validateManifestText } from "./manifest.mjs";

const HASH = /^[0-9a-f]{64}$/;
const POLICY = /^[0-9a-f]{56}$/;
const CHECK_RESULTS = new Set(["verified", "manifest_mismatch", "manifest_invalid", "binding_mismatch", "file_mismatch",
  "manifest_missing", "file_missing", "archive_record_mismatch", "store_unavailable", "error"]);
const NETWORK = /^[a-z0-9-]{1,32}$/;
const KEY = /^[0-9a-f]{56}$/;
const MAX_TX_HEX = 32 * 1024; // the ledger allows 16 KiB per transaction

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export { canonicalizeManifest };

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Checks a manifest upload is a canonical manifest whose files are all stored already. */
async function parseManifest(bytes, dataDir) {
  let manifest;
  try { manifest = validateManifestText(bytes.toString("utf8")); } catch (error) { throw httpError(400, error.message); }
  for (const file of manifestFiles(manifest)) {
    const size = await stat(join(dataDir, "blobs", file.fileHash)).then((info) => info.size, () => null);
    if (size === null) throw httpError(409, `Upload the evidence file ${file.fileName} before its manifest.`);
    if (size !== file.fileSize) throw httpError(400, `Manifest says ${file.fileSize} bytes for ${file.fileName}; the stored file has ${size}.`);
  }
  return manifest;
}

const isTime = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** Keeps the known fields of a half-signed transaction. The DApp checks its content before anyone signs. */
function parsePending(body, network, processId) {
  const { step, taskId, txHash, txCbor, firstSigner, evidenceManifestHash = null, signedAt } = body ?? {};
  if (!Number.isInteger(step) || step < 1 || typeof taskId !== "string" || !/^[a-z_]{1,64}$/.test(taskId)) throw httpError(400, "The pending transaction needs a step and a task.");
  if (!HASH.test(txHash ?? "") || !KEY.test(firstSigner ?? "") || !isTime(signedAt)) throw httpError(400, "The pending transaction needs a hash, its first signer and a time.");
  if (typeof txCbor !== "string" || !/^([0-9a-f]{2})+$/.test(txCbor) || txCbor.length > MAX_TX_HEX) throw httpError(400, "txCbor must be the transaction as hex.");
  if (evidenceManifestHash !== null && !HASH.test(evidenceManifestHash)) throw httpError(400, "evidenceManifestHash must be a SHA-256 hex digest.");
  return { network, processId, step, taskId, txHash, txCbor, firstSigner, evidenceManifestHash, signedAt };
}

function parseTiming(body) {
  const { network, processId = null, label, step, txHash, firstSignedAt, submittedAt, seenInBlockAt, visibleAt } = body ?? {};
  if (!NETWORK.test(network ?? "") || (processId !== null && !POLICY.test(processId)) || !HASH.test(txHash ?? "")
    || !Number.isInteger(step) || typeof label !== "string") throw httpError(400, "The timing record is incomplete.");
  if (![submittedAt, seenInBlockAt, visibleAt].every(isTime) || (firstSignedAt !== undefined && !isTime(firstSignedAt))) throw httpError(400, "The timing record has an invalid time.");
  return { network, processId, label: label.slice(0, 100), step, txHash, firstSignedAt, submittedAt, seenInBlockAt, visibleAt };
}

export function createEvidenceServer(options = {}) {
  const dataDir = resolve(options.dataDir ?? process.env.EVIDENCE_DIR ?? "evidence-data");
  const maxBytes = options.maxBytes ?? Number(process.env.EVIDENCE_MAX_BYTES ?? 25 * 1024 * 1024);
  const origins = options.origins ?? (process.env.EVIDENCE_ORIGINS ?? "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173")
    .split(",").map((value) => value.trim()).filter(Boolean);
  const { db = null, network: defaultNetwork = "preview", syncProcess = null, checkProcess = null } = options;
  // Chain readers by network name ("preview" → Koios, "devkit" → Yaci Store).
  const sources = options.sources ?? (options.koios ? { [defaultNetwork]: options.koios } : {});

  function cors(request, response) {
    const origin = request.headers.origin;
    if (origin && (origins.includes("*") || origins.includes(origin))) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
    }
    response.setHeader("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }

  function send(response, status, body) {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
  }

  async function readBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxBytes) throw httpError(413, `Upload exceeds ${maxBytes} bytes.`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function readJson(request) {
    const bytes = await readBody(request);
    try { return JSON.parse(bytes.toString("utf8")); } catch { throw httpError(400, "Body is not valid JSON."); }
  }

  async function writeObject(kind, hash, bytes) {
    const path = join(dataDir, kind, hash);
    // Content-addressed: an existing object with this hash already holds identical bytes.
    if (await stat(path).then(() => true, () => false)) return;
    await mkdir(join(dataDir, kind), { recursive: true });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, bytes);
    await rename(temporary, path);
  }

  const readObject = (kind, hash) => readFile(join(dataDir, kind, hash)).catch(() => null);

  function requireDb() {
    if (!db) throw httpError(501, "The process database is not enabled; set DATABASE_URL and restart the evidence server.");
    return db;
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").slice(1);
    const method = request.method;
    const network = url.searchParams.get("network") ?? defaultNetwork;
    if (!NETWORK.test(network)) throw httpError(400, "Unknown network.");

    if (url.pathname === "/health") {
      let database = db ? "connected" : "disabled";
      if (db) await db.ping().catch(() => { database = "error"; });
      send(response, database === "error" ? 503 : 200, { ok: database !== "error", database, networks: Object.keys(sources) });
      return;
    }

    // Content-addressed objects.
    if ((parts[0] === "blobs" || parts[0] === "manifests") && parts.length === 2 && HASH.test(parts[1])) {
      const [kind, hash] = parts;
      if (method === "GET") {
        const bytes = (kind === "manifests" && db ? await db.getManifestBytes(hash) : null) ?? await readObject(kind, hash);
        if (!bytes) { send(response, 404, { error: `No ${kind.slice(0, -1)} with hash ${hash}.` }); return; }
        response.writeHead(200, { "Content-Type": kind === "blobs" ? "application/octet-stream" : "application/json", "Content-Length": bytes.length, "Cache-Control": "no-store" });
        response.end(bytes);
        return;
      }
      if (method === "PUT") {
        const bytes = await readBody(request);
        const actual = sha256(bytes);
        if (actual !== hash) { send(response, 400, { error: `Body hashes to ${actual}, not ${hash}.` }); return; }
        if (kind === "manifests") {
          if (db) {
            const manifest = await parseManifest(bytes, dataDir);
            await db.insertManifest({ manifestHash: hash, canonicalBytes: bytes, manifest });
          } else {
            try { JSON.parse(bytes.toString("utf8")); } catch { throw httpError(400, "Manifest is not valid JSON."); }
          }
        }
        // Manifests go to disk as well, so the files alone can rebuild the database.
        await writeObject(kind, hash, bytes);
        send(response, 201, { hash, size: bytes.length, database: Boolean(db && kind === "manifests") });
        return;
      }
      send(response, 405, { error: "Method not allowed." });
      return;
    }

    // Two-person tasks: the transaction with the first signature waits here, one per process.
    if (parts[0] === "pending" && parts.length === 3 && NETWORK.test(parts[1]) && POLICY.test(parts[2])) {
      const path = join(dataDir, "pending", `${parts[1]}-${parts[2]}.json`);
      if (method === "GET") {
        const bytes = await readFile(path).catch(() => null);
        send(response, bytes ? 200 : 404, bytes ? JSON.parse(bytes.toString("utf8")) : { error: "No transaction is waiting for a second signature." });
      } else if (method === "PUT") {
        const pending = parsePending(await readJson(request), parts[1], parts[2]);
        await mkdir(join(dataDir, "pending"), { recursive: true });
        await writeFile(`${path}.tmp`, JSON.stringify(pending));
        await rename(`${path}.tmp`, path);
        send(response, 201, { txHash: pending.txHash });
      } else if (method === "DELETE") {
        await rm(path, { force: true });
        send(response, 200, { deleted: true });
      } else send(response, 405, { error: "Method not allowed." });
      return;
    }

    if (url.pathname === "/timings" && method === "POST") {
      const timing = parseTiming(await readJson(request));
      await mkdir(dataDir, { recursive: true });
      await appendFile(join(dataDir, "timings.jsonl"), `${JSON.stringify(timing)}\n`);
      send(response, 201, { txHash: timing.txHash });
      return;
    }

    // Database routes.
    if (parts[0] === "processes") {
      const database = requireDb();
      if (parts.length === 1 && method === "GET") { send(response, 200, { processes: await database.listProcesses(network) }); return; }
      const policyId = (parts[1] ?? "").toLowerCase();
      if (!POLICY.test(policyId)) throw httpError(400, "A process id is the 56-character policy id of its thread token.");
      if (parts.length === 2 && method === "GET") {
        const found = await database.getProcess(network, policyId);
        if (!found) { send(response, 404, { error: "This process has not been synced yet." }); return; }
        send(response, 200, found);
        return;
      }
      if (parts.length === 3 && (parts[2] === "sync" || parts[2] === "check") && method === "POST") {
        const source = sources[network];
        if (!source) throw httpError(400, `No chain source for network "${network}" (configured: ${Object.keys(sources).join(", ") || "none"}).`);
        if (parts[2] === "sync") {
          if (!syncProcess) throw httpError(501, "Chain sync is not configured.");
          const result = await syncProcess({ db: database, source, network, policyId });
          await database.markOrphans();
          send(response, 200, result);
        } else {
          if (!checkProcess) throw httpError(501, "Integrity checks are not configured.");
          send(response, 200, await checkProcess({ db: database, dataDir, source, network, policyId }));
        }
        return;
      }
    }

    if (url.pathname === "/verifications" && method === "POST") {
      const database = requireDb();
      const run = await readJson(request);
      if (!HASH.test(run.txHash ?? "")) throw httpError(400, "txHash must be a transaction hash.");
      if (!HASH.test(run.onChainHash ?? "")) throw httpError(400, "onChainHash must be a SHA-256 hex digest.");
      if (!CHECK_RESULTS.has(run.result)) throw httpError(400, `Unknown result ${run.result}.`);
      for (const key of ["recomputedManifestHash", "recomputedFileHash"]) {
        if (run[key] != null && !HASH.test(run[key])) throw httpError(400, `${key} must be a SHA-256 hex digest.`);
      }
      const saved = await database.insertVerification(network, {
        txHash: run.txHash, onChainHash: run.onChainHash, recomputedManifestHash: run.recomputedManifestHash ?? null,
        recomputedFileHash: run.recomputedFileHash ?? null, result: run.result,
        source: String(run.source ?? "browser").slice(0, 200), checkedBy: run.checkedBy === "server" ? "server" : "browser",
      });
      send(response, 201, saved);
      return;
    }

    send(response, 404, { error: "Not found." });
  }

  return createServer(async (request, response) => {
    cors(request, response);
    try {
      if (request.method === "OPTIONS") { response.writeHead(204); response.end(); return; }
      await handle(request, response);
    } catch (error) {
      if (!error.status) console.error(error);
      send(response, error.status ?? 500, { error: error.message ?? "Server error." });
    }
  });
}

/** Puts manifests already on disk (stored before the database existed) into the database. */
export async function importManifestsFromDisk(db, dataDir) {
  const dir = join(dataDir, "manifests");
  const names = await readdir(dir).catch(() => []);
  let imported = 0;
  for (const name of names.filter((item) => HASH.test(item))) {
    const bytes = await readFile(join(dir, name));
    if (sha256(bytes) !== name || await db.getManifestBytes(name)) continue;
    try {
      const manifest = await parseManifest(bytes, dataDir);
      await db.insertManifest({ manifestHash: name, canonicalBytes: bytes, manifest });
      imported++;
    } catch { /* not a usable manifest; leave it on disk */ }
  }
  return imported;
}

async function main() {
  const port = Number(process.env.EVIDENCE_PORT ?? 8787);
  const host = process.env.EVIDENCE_HOST ?? "127.0.0.1";
  const dataDir = resolve(process.env.EVIDENCE_DIR ?? "evidence-data");
  const network = process.env.CARDANO_NETWORK ?? "preview";
  let db = null;
  let sources = {};
  let syncProcess = null;
  let checkProcess = null;
  if (process.env.DATABASE_URL) {
    const [{ createDatabase }, chain, integrity, models] = await Promise.all([
      import("./db.mjs"), import("./chain-sync.mjs"), import("./integrity.mjs"), import("./bpmn-model.mjs"),
    ]);
    db = createDatabase(process.env.DATABASE_URL);
    const applied = await db.migrate();
    if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);
    const imported = await importManifestsFromDisk(db, dataDir);
    if (imported) console.log(`Imported ${imported} manifests from ${dataDir}`);
    for (const entry of await models.loadModels()) {
      const problems = models.checkModel(entry.model, models.implementedTransitions(entry));
      await db.registerModel({ hash: entry.hash, modelId: entry.model.modelId, file: entry.file, bytes: entry.bytes, problems });
      console.log(`Model ${entry.file}: ${entry.hash}${problems.length ? ` (${problems.length} inconsistencies)` : ""}`);
    }
    sources = chain.createChainSources();
    syncProcess = chain.syncProcess;
    checkProcess = integrity.checkProcess;
  }
  createEvidenceServer({ dataDir, db, sources, network, syncProcess, checkProcess }).listen(port, host, () => {
    console.log(`Evidence server on http://${host}:${port}, files in ${dataDir}, database ${db ? "enabled" : "disabled (set DATABASE_URL)"}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
