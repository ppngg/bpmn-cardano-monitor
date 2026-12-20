// Rebuilds a process and its transitions from Koios, for the database.
// Mirrors src/cardano/history.ts and scripts/verify-preview-run.mjs, but runs in Node:
// the server reads the chain itself instead of trusting what a browser reports.

import { parseDatumCbor } from "@meshsdk/core-cst";
import definition from "../src/domain/transitions.json" with { type: "json" };
import { depthOf } from "./confirmation.mjs";

export const PROCESS_TOKEN_HEX = "50524f43455353"; // "PROCESS"
const STATES = ["draft", "submitted", "under_review", "revision_requested", "approved", "archived"];
// The implemented transitions (shared with the app: src/domain/transitions.json).
const TRANSITIONS = definition.transitions.map((t) => ({ ...t, evidence: t.evidenceRequired }));
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

export function createKoiosClient(baseUrl = process.env.KOIOS_URL ?? "https://preview.koios.rest/api/v1", { attempts = 4, baseDelayMs = 1_000 } = {}) {
  async function request(path, body) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)));
      try {
        const response = await fetch(`${baseUrl}/${path}`, body
          ? { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }
          : { headers: { Accept: "application/json" } });
        if (response.ok) return await response.json();
        lastError = new Error(`Koios ${path.split("?")[0]} failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
        if (!RETRY_STATUSES.has(response.status)) lastError.final = true;
      } catch (error) {
        lastError = error; // network error: retry
      }
      if (lastError?.final) throw lastError;
    }
    if (lastError?.message?.startsWith("Koios ")) throw lastError;
    throw new Error(`Koios at ${baseUrl} could not be reached after ${attempts} attempts (${lastError?.cause?.code ?? lastError?.message}).`);
  }

  return {
    assetTxs: (policyId) => request(`asset_txs?_asset_policy=${policyId}&_asset_name=${PROCESS_TOKEN_HEX}&_history=true`),
    async txInfo(hashes) {
      const result = [];
      for (let i = 0; i < hashes.length; i += 50) {
        result.push(...await request("tx_info", {
          _tx_hashes: hashes.slice(i, i + 50), _inputs: false, _metadata: false, _assets: true,
          _withdrawals: false, _certs: false, _scripts: true, _bytecode: true, // inline datums need both
        }));
      }
      return result;
    },
    async tip() { return { height: Number((await request("tip"))[0].block_no) }; },
    async securityParam() { return Number((await request("genesis"))[0].securityparam); },
  };
}

/**
 * Yaci DevKit's indexer (Yaci Store, Blockfrost-style), returning the same Koios-shaped rows as
 * createKoiosClient. Mirrors src/cardano/yaci.ts. /txs/{hash} is 404 until the tx is in a block
 * and carries no block time, so the time comes from /blocks/{height}.
 */
export function createYaciClient(baseUrl = process.env.YACI_STORE_URL ?? "http://localhost:8080/api/v1") {
  async function get(path, notFound) {
    let response;
    try {
      response = await fetch(`${baseUrl}/${path}`, { headers: { Accept: "application/json" } });
    } catch (error) {
      throw new Error(`Yaci Store at ${baseUrl} could not be reached (${error.message}). Is the DevKit devnet running with Yaci Store?`);
    }
    if (response.status === 404 && notFound !== undefined) return notFound;
    if (!response.ok) throw new Error(`Yaci Store ${path} failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
    return response.json();
  }
  const blockTimes = new Map();
  const toKoiosOutput = (output, txHash) => ({
    tx_hash: txHash,
    tx_index: output.output_index,
    payment_addr: { bech32: output.address },
    value: String(output.amount.find((item) => item.unit === "lovelace")?.quantity ?? "0"),
    asset_list: output.amount.filter((item) => item.unit !== "lovelace").map((item) => ({
      policy_id: item.unit.slice(0, 56), asset_name: item.unit.slice(56), quantity: String(item.quantity),
    })),
    inline_datum: output.inline_datum ? { bytes: output.inline_datum } : null,
  });
  return {
    async assetTxs(policyId) {
      const rows = [];
      for (let page = 1; ; page++) {
        const batch = await get(`assets/${policyId}${PROCESS_TOKEN_HEX}/transactions?count=100&page=${page}`, []);
        rows.push(...batch);
        if (batch.length < 100) break;
      }
      return rows.map((row) => ({ tx_hash: row.tx_hash }));
    },
    async txInfo(hashes) {
      const txs = (await Promise.all(hashes.map((hash) => get(`txs/${hash}`, null)))).filter(Boolean);
      return Promise.all(txs.map(async (tx) => {
        if (tx.block_height != null && !blockTimes.has(tx.block_height)) {
          const block = await get(`blocks/${tx.block_height}`, null).catch(() => null);
          if (block?.time) blockTimes.set(tx.block_height, block.time);
        }
        return {
          tx_hash: tx.hash,
          block_height: tx.block_height ?? null,
          tx_timestamp: blockTimes.get(tx.block_height),
          fee: tx.fees != null ? String(tx.fees) : null,
          outputs: (tx.outputs ?? []).map((output) => toKoiosOutput(output, tx.hash)),
        };
      }));
    },
    async tip() { return { height: Number((await get("blocks/latest")).height) }; },
    async securityParam() { return Number((await get("genesis")).security_param); },
  };
}

/** Chain sources by network name, as stored in the database's network column. */
export function createChainSources() {
  return { preview: createKoiosClient(), devkit: createYaciClient() };
}

export function decodeProcessDatum(cbor) {
  const root = parseDatumCbor(cbor);
  const f = root.fields;
  if (Number(root.constructor) !== 0 || f?.length !== 9) throw new Error("unexpected process datum shape");
  const state = STATES[Number(f[2].constructor)];
  if (!state) throw new Error("unknown process state");
  return {
    instanceId: f[0].bytes,
    modelHash: f[1].bytes,
    state,
    step: Number(f[3].int),
    roles: { applicant: f[4].bytes, reviewer: f[5].bytes, manager: f[6].bytes, archivist: f[7].bytes },
    evidenceHash: f[8].bytes || null,
  };
}

const holdsToken = (output, policyId) => (output.asset_list ?? []).some((asset) =>
  asset.policy_id === policyId && asset.asset_name === PROCESS_TOKEN_HEX && String(asset.quantity) === "1");

const sameRoles = (a, b) => ["applicant", "reviewer", "manager", "archivist"].every((role) => a.roles[role] === b.roles[role]);

/**
 * Pure: Koios tx_info rows → the process row and its transitions, with warnings for anything
 * the validator should have prevented. Unconfirmed transactions are ignored.
 */
export function buildSync(txs, policyId) {
  const warnings = [];
  const steps = [];
  for (const tx of txs) {
    if (tx.block_height == null) continue;
    const outputs = (tx.outputs ?? []).filter((output) => holdsToken(output, policyId));
    const short = `${tx.tx_hash.slice(0, 12)}…`;
    if (outputs.length !== 1) { warnings.push(`${short} has ${outputs.length} outputs holding the process token; skipped.`); continue; }
    const bytes = outputs[0].inline_datum?.bytes;
    if (!bytes) { warnings.push(`${short} has no inline process datum; skipped.`); continue; }
    try {
      steps.push({ tx, output: outputs[0], datumCbor: bytes, datum: decodeProcessDatum(bytes) });
    } catch (error) {
      warnings.push(`${short}: ${error.message}; skipped.`);
    }
  }
  steps.sort((a, b) => a.datum.step - b.datum.step || a.tx.block_height - b.tx.block_height);
  // A step claimed twice can only be provider lag or a rollback; the later block wins.
  const byStep = new Map();
  for (const step of steps) {
    if (byStep.has(step.datum.step)) warnings.push(`Two transactions claim step ${step.datum.step}; kept the later one.`);
    byStep.set(step.datum.step, step);
  }
  const ordered = [...byStep.values()];
  if (!ordered.length) throw new Error(`No confirmed transaction carrying process token ${policyId} was found.`);
  if (ordered[0].datum.step !== 0) warnings.push(`The earliest state found is step ${ordered[0].datum.step}, not the creation step 0.`);

  const transitions = ordered.map((current, index) => {
    const previous = index > 0 ? ordered[index - 1] : null;
    const d = current.datum;
    let definition;
    if (previous) {
      const p = previous.datum;
      if (d.step !== p.step + 1) warnings.push(`Steps ${p.step + 1}–${d.step - 1} are missing from the provider response.`);
      if (d.instanceId !== p.instanceId || d.modelHash !== p.modelHash || !sameRoles(d, p)) {
        warnings.push(`Step ${d.step} changed the instance id, model hash or role keys, which the validator forbids.`);
      }
      definition = TRANSITIONS.find((item) => item.from === p.state && item.to === d.state);
      if (!definition) warnings.push(`Step ${d.step} moves ${p.state} → ${d.state}, which is not in the process model.`);
      if (definition?.evidence && !d.evidenceHash) warnings.push(`Step ${d.step} (${definition.taskId}) carries no evidence commitment.`);
    }
    const role = previous ? definition?.role ?? "unknown" : "applicant";
    const seconds = current.tx.tx_timestamp ?? current.tx.block_time;
    return {
      txHash: current.tx.tx_hash,
      step: d.step,
      taskId: previous ? definition?.taskId ?? "unrecognised" : "create_process",
      fromState: previous?.datum.state ?? null,
      toState: d.state,
      role,
      signerKeyHash: d.roles[role] ?? "",
      evidenceHash: d.evidenceHash,
      outputIndex: current.output.tx_index,
      datumCbor: current.datumCbor,
      blockHeight: current.tx.block_height,
      blockTime: seconds != null ? new Date(Number(seconds) * 1000).toISOString() : new Date(0).toISOString(),
      feeLovelace: current.tx.fee ?? null,
    };
  });

  const first = ordered[0];
  const latest = ordered.at(-1);
  return {
    warnings,
    transitions,
    process: {
      policyId,
      instanceId: latest.datum.instanceId,
      modelHash: latest.datum.modelHash,
      roles: latest.datum.roles,
      scriptAddress: latest.output.payment_addr?.bech32 ?? "",
      creationTxHash: first.tx.tx_hash,
      currentState: latest.datum.state,
      currentStep: latest.datum.step,
      currentTxHash: latest.tx.tx_hash,
    },
  };
}

/** Reads the token's whole trail from Koios and writes it to the database in one transaction. */
export async function syncProcess({ db, source, koios, network = "preview", policyId }) {
  koios = source ?? koios;
  if (!/^[0-9a-f]{56}$/.test(policyId)) throw Object.assign(new Error("A process id is the 56-character policy id of its thread token."), { status: 400 });
  const assetTxs = await koios.assetTxs(policyId);
  const hashes = [...new Set(assetTxs.map((row) => row.tx_hash))];
  if (!hashes.length) throw Object.assign(new Error(`Koios knows no transaction for process ${policyId}.`), { status: 404 });
  const sync = buildSync(await koios.txInfo(hashes), policyId);
  // Tip and k are optional: without them depths are reported as unknown, nothing else changes.
  const tipHeight = koios.tip ? (await koios.tip().catch(() => null))?.height ?? null : null;
  const securityParam = koios.securityParam ? await koios.securityParam().catch(() => null) : null;
  const saved = await db.saveSync(network, sync, { tipHeight, securityParam });
  const latest = sync.transitions.at(-1);
  return { policyId, ...saved, currentState: sync.process.currentState, currentStep: sync.process.currentStep, warnings: sync.warnings,
    tipHeight, securityParam, latest: depthOf(network, latest.blockHeight, tipHeight, securityParam) };
}
