#!/usr/bin/env node
/**
 * Independent check of a live Preview process run, straight from Koios (no browser, no app state).
 *
 *   node scripts/verify-preview-run.mjs <policy-id | creation-tx-hash> [output.md]
 *
 * Reads every transaction that moved the PROCESS thread token, decodes each inline datum and
 * checks the chain invariants of the process state machine. Prints a report and, if an output
 * path is given, writes it as Markdown (thesis evidence). Exit code 1 if any check fails.
 * Signers: Koios tx_info does not list required signers, so the script also fetches each tx's CBOR
 * (tx_cbor), decodes the body's required signers and the vkey witnesses, and checks that every
 * step lists and is signed by the keys the datum assigns to the roles of that task.
 *
 * Both contract versions are supported: the first (9-field datum, one signer per task) and the current
 * one (10 fields: also the depositor; two signers for approve, reject and archive; exact deposit;
 * closing burns the token and returns the deposit; cancelling does the same before an end state, with the
 * manager's signature too).
 *
 * Separation of duties: add --sod to also require four pairwise distinct role keys and, with
 * --model <file.bpmn> (default: the deployed model of the contract version), that the datum's model hash is the
 * SHA-256 of that BPMN file. Optional: --negative <wrong-wallet-tests.json> (downloaded from the app)
 * adds the wrong-wallet attempts to the report and checks that each was rejected.
 *
 * Yaci DevKit (local devnet): add --devkit to read from Yaci Store instead of Koios
 * (YACI_STORE_URL, default http://localhost:8080/api/v1). The rows are mapped to Koios's shape,
 * so the same checks run. Yaci Store does not keep tx CBOR by default, so size is left blank.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Address, Crypto, Ed25519PublicKey, applyParamsToScript, deserializeTx, parseDatumCbor, resolvePlutusScriptAddress, resolvePlutusScriptHash } from "@meshsdk/core-cst";
import { addMissingTxInfo } from "../evidence-server/koios-fallback.mjs";

const argv = process.argv.slice(2);
const option = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
const DEVKIT = argv.includes("--devkit");
const SOD = argv.includes("--sod");
const MODEL_FILES = { 1: "models/document-approval-v1.bpmn", 2: "models/document-approval-choreography-v2.bpmn" };
const VALIDATORS = { 1: "onchain/plutus-v1.json", 2: "onchain/plutus.json" };
const DEPOSIT = 3_000_000n;
const NEGATIVE_FILE = option("--negative");
const ROLES = ["applicant", "reviewer", "manager", "archivist"];
const KOIOS = process.env.KOIOS_URL ?? "https://preview.koios.rest/api/v1";
const YACI = process.env.YACI_STORE_URL ?? "http://localhost:8080/api/v1";
const SOURCE = DEVKIT ? `Yaci Store (${YACI})` : `Koios (${KOIOS})`;
const NETWORK = DEVKIT ? "Yaci DevKit" : "Preview";
const TOKEN = "50524f43455353"; // "PROCESS"
const STATES = ["draft", "submitted", "under_review", "revision_requested", "approved", "archived", "rejected", "withdrawn"];
// Written out here on purpose: the verifier does not share the app's tables.
const TASKS_V1 = {
  "draft>submitted": { label: "Submit document", evidence: true, signers: ["applicant"] },
  "submitted>under_review": { label: "Start review", evidence: false, signers: ["reviewer"] },
  "under_review>revision_requested": { label: "Request revision", evidence: true, signers: ["reviewer"] },
  "revision_requested>submitted": { label: "Resubmit document", evidence: true, signers: ["applicant"] },
  "under_review>approved": { label: "Approve document", evidence: true, signers: ["manager"] },
  "approved>archived": { label: "Archive document", evidence: false, signers: ["archivist"] },
};
const TASKS_V2 = {
  ...TASKS_V1,
  "under_review>approved": { label: "Approve document", evidence: true, signers: ["reviewer", "manager"] },
  "approved>archived": { label: "Archive document", evidence: true, signers: ["archivist", "manager"] },
  "under_review>rejected": { label: "Reject document", evidence: true, signers: ["reviewer", "manager"] },
  "revision_requested>withdrawn": { label: "Withdraw document", evidence: false, signers: ["applicant"] },
};
const TASKS = { 1: TASKS_V1, 2: TASKS_V2 };
const END_STATES = { 1: ["archived"], 2: ["archived", "rejected", "withdrawn"] };

async function koios(path, body) {
  const response = await fetch(`${KOIOS}/${path}`, body
    ? { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }
    : { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`Koios ${path} failed (${response.status}): ${await response.text()}`);
  return response.json();
}

async function yaci(path) {
  const response = await fetch(`${YACI}/${path}`, { headers: { Accept: "application/json" } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Yaci Store ${path} failed (${response.status}): ${await response.text()}`);
  return response.json();
}

/** A Yaci Store output in the Koios tx_info output shape. */
const yaciOut = (o, hash) => ({
  tx_hash: hash, tx_index: o.output_index, payment_addr: { bech32: o.address },
  value: String(o.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
  asset_list: o.amount.filter((a) => a.unit !== "lovelace").map((a) => ({ policy_id: a.unit.slice(0, 56), asset_name: a.unit.slice(56), quantity: String(a.quantity) })),
  inline_datum: o.inline_datum ? { bytes: o.inline_datum } : null,
});

async function yaciTxInfo(hashes) {
  const txs = await Promise.all(hashes.map((hash) => yaci(`txs/${hash}`)));
  return Promise.all(txs.filter(Boolean).map(async (tx) => ({
    tx_hash: tx.hash, block_height: tx.block_height ?? null, fee: tx.fees,
    block_time: tx.block_height != null ? (await yaci(`blocks/${tx.block_height}`))?.time : undefined,
    inputs: (tx.inputs ?? []).map((i) => yaciOut(i, i.tx_hash)),
    outputs: (tx.outputs ?? []).map((o) => yaciOut(o, tx.hash)),
  })));
}

const txInfo = async (hashes) => DEVKIT ? yaciTxInfo(hashes) : addMissingTxInfo(koios, hashes, await koios("tx_info", {
  _tx_hashes: hashes, _inputs: true, _metadata: false, _assets: true,
  _withdrawals: false, _certs: false, _scripts: true, _bytecode: true,
}));

/** Required signers and vkey-witness key hashes of each tx, from its CBOR (Koios only). */
async function signersOf(hashes) {
  if (DEVKIT || !hashes.length) return new Map();
  await Crypto.ready();
  const rows = await koios("tx_cbor", { _tx_hashes: hashes });
  return new Map(rows.map((row) => {
    const tx = deserializeTx(row.cbor);
    const required = (tx.body().requiredSigners()?.toCore() ?? []).map(String);
    const witnesses = (tx.witnessSet().vkeys()?.toCore() ?? []).map(([vkey]) => Ed25519PublicKey.fromHex(vkey).hash().hex());
    return [row.tx_hash, { required, witnesses }];
  }));
}

const assetTxs = async (policy) => DEVKIT
  // Yaci Store lists the closing (a burn) only in the mint history.
  ? [...(await yaci(`assets/${policy}${TOKEN}/transactions?count=100`)) ?? [],
    ...((await yaci(`assets/${policy}${TOKEN}/history?count=100`)) ?? []).filter((item) => Number(item.quantity) < 0)]
  : koios(`asset_txs?_asset_policy=${policy}&_asset_name=${TOKEN}&_history=true`);

function decodeDatum(cbor) {
  const root = parseDatumCbor(cbor);
  const f = root.fields;
  if (Number(root.constructor) !== 0 || (f.length !== 9 && f.length !== 10)) throw new Error("unexpected datum shape");
  return {
    instanceId: f[0].bytes, modelHash: f[1].bytes, state: STATES[Number(f[2].constructor)], step: Number(f[3].int),
    roles: [f[4].bytes, f[5].bytes, f[6].bytes, f[7].bytes].join(","), evidence: f[8].bytes,
    version: f.length === 10 ? 2 : 1, depositor: f[9]?.bytes ?? null,
    roleKeys: Object.fromEntries(ROLES.map((role, index) => [role, f[4 + index].bytes])),
  };
}

const holds = (output, policy) => (output.asset_list ?? []).some((a) => a.policy_id === policy && a.asset_name === TOKEN && String(a.quantity) === "1");
// Koios tx_info gives tx_timestamp (seconds); some versions use block_time.
const isoTime = (seconds) => (Number.isFinite(Number(seconds)) && seconds != null ? new Date(Number(seconds) * 1000).toISOString() : "—");
const paymentKey = (address) => { const part = Address.fromBech32(address).getProps().paymentPart; return part?.type === 0 ? part.hash : null; };
const ada = (lovelace) => (Number(lovelace) / 1e6).toFixed(6);

/** The process id our validator has when it is created from this seed UTxO. */
function derivedPolicy(version, seed) {
  const validator = JSON.parse(readFileSync(VALIDATORS[version], "utf8")).validators.find((item) => item.title === "process.process_state.mint");
  const code = applyParamsToScript(validator.compiledCode, [{ alternative: 0, fields: [seed.tx_hash, Number(seed.tx_index)] }, TOKEN]);
  return resolvePlutusScriptHash(resolvePlutusScriptAddress({ code, version: "V3" }, 0));
}

async function main() {
  const valued = new Set(["--model", "--negative"]);
  const [arg, outPath] = argv.filter((value, index) => !value.startsWith("--") && !valued.has(argv[index - 1]));
  if (!arg) throw new Error("usage: node scripts/verify-preview-run.mjs <policy-id | creation-tx-hash> [output.md] [--devkit]");
  let policy = arg.toLowerCase();
  if (/^[0-9a-f]{64}$/.test(policy)) {
    const [tx] = await txInfo([policy]);
    const token = (tx?.outputs ?? []).flatMap((o) => o.asset_list ?? []).find((a) => a.asset_name === TOKEN);
    if (!token) throw new Error("That transaction holds no PROCESS token.");
    policy = token.policy_id;
  }
  const tokenTxs = await assetTxs(policy);
  const txs = await txInfo([...new Set(tokenTxs.map((t) => t.tx_hash))]);

  const checks = [];
  const check = (ok, text) => checks.push({ ok: Boolean(ok), text });
  const confirmed = txs.filter((tx) => tx.block_height != null);
  const tokenOutputs = (tx) => (tx.outputs ?? []).filter((o) => holds(o, policy));
  // Closing burns the token: that transaction spends it and has no output holding it.
  const closings = confirmed.filter((tx) => !tokenOutputs(tx).length && (tx.inputs ?? []).some((i) => holds(i, policy)));
  const steps = confirmed.filter((tx) => !closings.includes(tx)).map((tx) => {
    const outs = tokenOutputs(tx);
    check(outs.length === 1, `${tx.tx_hash.slice(0, 12)}…: exactly one output holds the thread token (found ${outs.length})`);
    const out = outs[0];
    const datum = out?.inline_datum?.bytes ? decodeDatum(out.inline_datum.bytes) : null;
    check(datum, `${tx.tx_hash.slice(0, 12)}…: token output has a decodable inline datum`);
    return { tx, out, datum };
  }).filter((s) => s.datum).sort((a, b) => a.datum.step - b.datum.step);

  if (!steps.length) throw new Error(`No confirmed state transactions for policy ${policy}.`);
  const first = steps[0];
  const minted = (first.tx.assets_minted ?? []).filter((a) => a.policy_id === policy);
  check(first.datum.step === 0 && first.datum.state === "draft", "creation: datum is Draft, step 0");
  check(first.datum.evidence === "", "creation: evidence commitment is empty");
  check(first.datum.instanceId.length === 64 && first.datum.modelHash.length === 64, "creation: instance id and model hash are 32 bytes");
  if (first.tx.assets_minted) check(minted.length === 1 && String(minted[0].quantity) === "1" && minted[0].asset_name === TOKEN, "creation: exactly one PROCESS token minted");
  check(!(first.tx.inputs ?? []).some((i) => holds(i, policy)), "creation: no earlier token was spent (fresh mint)");
  const version = first.datum.version;
  check((first.tx.inputs ?? []).some((input) => derivedPolicy(version, input) === policy),
    `creation: the process id is the hash of our validator (${VALIDATORS[version]}) with a spent input as its seed`);
  const MODEL_FILE = option("--model") ?? MODEL_FILES[version];
  const roleKeys = first.datum.roleKeys;
  const keyOf = (role) => (role === "depositor" ? first.datum.depositor : roleKeys[role]);
  const distinctRoles = new Set(Object.values(roleKeys)).size;
  const modelFileHash = existsSync(MODEL_FILE) ? createHash("sha256").update(readFileSync(MODEL_FILE)).digest("hex") : null;
  if (SOD) {
    check(distinctRoles === 4, `separation of duties: the four role keys are pairwise distinct (${distinctRoles} distinct)`);
    check(modelFileHash && first.datum.modelHash === modelFileHash, `model: datum model hash is the SHA-256 of ${MODEL_FILE}${modelFileHash ? "" : " (file not found)"}`);
  }
  if (version === 2) {
    check(first.out.value === String(DEPOSIT), `creation: exactly 3 ADA locked (${first.out.value} lovelace)`);
    check(distinctRoles === 4 && Object.values(roleKeys).every((key) => /^[0-9a-f]{56}$/.test(key)), "creation: four different 28-byte role keys");
    check(/^[0-9a-f]{56}$/.test(first.datum.depositor), "creation: the depositor is a 28-byte key hash");
    check(first.datum.depositor !== roleKeys.manager, "creation: the depositor is not the manager");
  }
  const signers = await signersOf([...steps.map((s) => s.tx), ...closings].map((tx) => tx.tx_hash)).catch((error) => { console.error(`Signer check skipped: ${error.message}`); return new Map(); });

  const rows = [];
  /** Every listed role key is required and has signed, and no other key was required. */
  const checkSigners = (at, tx, roles) => {
    const signed = signers.get(tx.tx_hash);
    if (!signed) return;
    const keys = roles.map(keyOf);
    check(signed.required.length === keys.length && keys.every((key) => signed.required.includes(key)),
      `${at}: required signers are ${roles.map((role, i) => `the ${role} key ${keys[i].slice(0, 10)}…`).join(" and ")} (listed: ${signed.required.map((k) => `${k.slice(0, 10)}…`).join(", ") || "none"})`);
    roles.forEach((role, i) => check(signed.witnesses.includes(keys[i]), `${at}: the ${role} key signed the transaction`));
  };
  const signedBy = (tx) => signers.get(tx.tx_hash)?.witnesses.map((k) =>
    ROLES.filter((role) => roleKeys[role] === k).join("/") || (k === first.datum.depositor ? "depositor" : `${k.slice(0, 8)}…`)).join(", ");
  if (version === 2) checkSigners("creation", first.tx, ["depositor"]);
  steps.forEach((current, index) => {
    const previous = steps[index - 1];
    const d = current.datum;
    let task = "Create process";
    if (previous) {
      const p = previous.datum;
      const transition = TASKS[version][`${p.state}>${d.state}`];
      task = transition?.label ?? "INVALID";
      const at = `step ${d.step}`;
      check(transition, `${at}: ${p.state} → ${d.state} is a legal BPMN transition`);
      check(d.step === p.step + 1, `${at}: step increased by exactly one`);
      check(d.instanceId === first.datum.instanceId && d.modelHash === first.datum.modelHash && d.roles === first.datum.roles && d.depositor === first.datum.depositor, `${at}: instance id, model hash${version === 2 ? ", roles and depositor" : " and roles"} unchanged`);
      check(current.out.payment_addr.bech32 === previous.out.payment_addr.bech32, `${at}: state stays at the script address`);
      check(String(current.out.value) === String(previous.out.value), `${at}: locked lovelace unchanged (${current.out.value})`);
      check((current.tx.inputs ?? []).some((i) => i.tx_hash === previous.tx.tx_hash && i.tx_index === previous.out.tx_index), `${at}: previous state UTxO ${previous.tx.tx_hash.slice(0, 8)}…#${previous.out.tx_index} was consumed`);
      if (transition?.evidence) check(/^[0-9a-f]{64}$/.test(d.evidence), `${at}: evidence commitment is 32 bytes`);
      else if (transition) check(d.evidence === "", `${at}: no evidence commitment, as the task has none`);
      if (transition) checkSigners(at, current.tx, transition.signers);
    }
    rows.push({ signedBy: signedBy(current.tx), step: d.step, task, state: d.state, tx: current.tx.tx_hash, block: current.tx.block_height,
      time: isoTime(current.tx.tx_timestamp ?? current.tx.block_time), fee: current.tx.fee, size: current.tx.tx_size, evidence: d.evidence });
  });
  const last = steps.at(-1).datum;
  check(closings.length <= 1, `closing: at most one transaction burned the token (${closings.length})`);
  // The validator allows closing only in an end state and cancelling only before one.
  const cancelled = version === 2 && closings.length > 0 && !END_STATES[version].includes(last.state);
  for (const tx of closings) {
    const state = steps.at(-1);
    const at = cancelled ? "cancellation" : "closing";
    if (!cancelled) check(END_STATES[version].includes(last.state), `${at}: the process was in an end state (${last.state})`);
    check((tx.inputs ?? []).some((i) => i.tx_hash === state.tx.tx_hash && i.tx_index === state.out.tx_index), `${at}: the last state UTxO was consumed`);
    const burned = (tx.assets_minted ?? []).filter((a) => a.policy_id === policy);
    if (tx.assets_minted) check(burned.length === 1 && String(burned[0].quantity) === "-1" && burned[0].asset_name === TOKEN, `${at}: exactly one PROCESS token burned`);
    const returned = (tx.outputs ?? []).filter((o) => paymentKey(o.payment_addr.bech32) === first.datum.depositor);
    check(returned.some((o) => BigInt(o.value) >= DEPOSIT), `${at}: an output of at least 3 ADA pays the depositor`);
    checkSigners(at, tx, cancelled ? ["depositor", "manager"] : ["depositor"]);
    rows.push({ signedBy: signedBy(tx), step: last.step + 1, task: cancelled ? "Cancel process" : "Close process", state: cancelled ? "cancelled" : "closed", tx: tx.tx_hash, block: tx.block_height,
      time: isoTime(tx.tx_timestamp ?? tx.block_time), fee: tx.fee, size: tx.tx_size, evidence: "" });
  }
  const negatives = NEGATIVE_FILE ? JSON.parse(readFileSync(NEGATIVE_FILE, "utf8")) : [];
  for (const n of negatives) {
    check(n.processId === policy && n.roleKey !== n.connectedKey && n.outcome !== "MISSED" && !n.acceptedTxHash && !steps.some((s) => s.tx.tx_hash === n.bodyHash),
      `negative ${n.id}: ${n.task} from ${n.state} with the wrong wallet (${n.connectedKey.slice(0, 10)}… instead of ${n.requiredRole} ${n.roleKey.slice(0, 10)}…) was refused: ${n.outcome}`);
  }
  check(steps.length + closings.length === txs.length, `every token transaction was a valid confirmed state step${closings.length ? ` or the ${cancelled ? "cancellation" : "closing"}` : ""} (${steps.length + closings.length}/${txs.length})`);

  const failed = checks.filter((c) => !c.ok);
  const totalFee = rows.reduce((sum, r) => sum + Number(r.fee), 0);
  const md = [
    `# ${NETWORK} live run: process ${policy}`,
    "",
    `Verified ${new Date().toISOString()} from ${SOURCE} by \`scripts/verify-preview-run.mjs\`.`,
    "",
    `- Process id (thread-token policy): \`${policy}\``,
    `- Script address: \`${first.out.payment_addr.bech32}\``,
    `- Instance id: \`${first.datum.instanceId}\``,
    `- Model hash: \`${first.datum.modelHash}\``,
    `- Final state: **${last.state}**, step ${last.step}${closings.length ? (cancelled ? ", cancelled" : ", closed") : ""}`,
    `- Contract version: ${version}`,
    ...(version === 2 ? [`- Depositor: \`${first.datum.depositor}\``] : []),
    `- Model file ${MODEL_FILE}: ${modelFileHash ? `\`${modelFileHash}\` (${modelFileHash === first.datum.modelHash ? "matches the datum" : "differs from the datum"})` : "not found"}`,
    `- Role keys (${distinctRoles} distinct): ${ROLES.map((role) => `${role} \`${roleKeys[role]}\``).join(", ")}`,
    `- Transactions: ${rows.length}; total fees ${ada(totalFee)} tADA`,
    "",
    "| Step | Task | State after | Tx hash | Block | Time (UTC) | Fee (tADA) | Size (B) | Signed by | Evidence commitment |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.step} | ${r.task} | ${r.state} | \`${r.tx}\` | ${r.block} | ${r.time} | ${ada(r.fee)} | ${r.size ?? ""} | ${r.signedBy ?? ""} | ${r.evidence ? `\`${r.evidence}\`` : "—"} |`),
    "",
    `## Invariant checks: ${checks.length - failed.length}/${checks.length} passed`,
    "",
    ...checks.map((c) => `- ${c.ok ? "✅" : "❌"} ${c.text}`),
    "",
    ...(negatives.length ? [
      "## Wrong-wallet attempts (separation-of-duties negative tests)",
      "",
      "| Test | Step tried | From state | Role key | Signed by | Evaluator | Node | Outcome |",
      "|---|---|---|---|---|---|---|---|",
      ...negatives.map((n) => `| ${n.id} | ${n.task} | ${n.state} | ${n.requiredRole} \`${n.roleKey.slice(0, 16)}…\` | \`${n.connectedKey.slice(0, 16)}…\` | ${n.evaluator} | ${n.node} | **${n.outcome}** |`),
      "",
    ] : []),
    DEVKIT
      ? "Not checked here: required signers (Yaci Store does not index them; the validator enforces them on every spend, and `npm run devkit:test` checks them in the submitted bodies)."
      : signers.size ? "Signers decoded from each transaction's CBOR (Koios tx_cbor)." : "Signers not checked (Koios tx_cbor unavailable).",
    "",
  ].join("\n");
  console.log(md);
  if (outPath) writeFileSync(outPath, md);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
