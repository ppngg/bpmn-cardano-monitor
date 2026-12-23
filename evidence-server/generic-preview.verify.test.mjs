/**
 * Independent check of a generic-validator run on Cardano Preview (generic.html), from public
 * chain data only (Koios). Runs with `npm run verify:generic` or when GENERIC_RUN_LOG is set; skipped in the normal test suite.
 *
 *   GENERIC_RUN_LOG       run log downloaded from generic.html (default preview-runs/generic-2026-12-23/generic-preview-run.json)
 *   GENERIC_POLICY        policy ID to check (default: the instance in the run log; required if it holds several)
 *   GENERIC_EVIDENCE_DIR  folder with the evidence files (default: evidence/ beside the run log, if present).
 *                         Files are matched by SHA-256, not by name. The 2026-12-23 run used the
 *                         SoD run's PDFs: GENERIC_EVIDENCE_DIR=preview-runs/sod-2026-12-18/evidence
 *
 * Writes verify.md and verify.json beside the run log.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Crypto, Ed25519PublicKey, deserializeTx } from "@meshsdk/core-cst";
import { compileModel, parseBpmn } from "./bpmn-model.mjs";
import { decodeGenericDatum, deriveGenericContract } from "../src/cardano/generic-contract.ts";
import { canonicalizeManifest } from "../src/evidence/hash.ts";

const ENABLED = process.env.npm_lifecycle_event === "verify:generic" || Boolean(process.env.GENERIC_RUN_LOG);
const ROOT = resolve(import.meta.dirname, "..");
const LOG = resolve(process.env.GENERIC_RUN_LOG ?? join(ROOT, "preview-runs/generic-2026-12-23/generic-preview-run.json"));
const KOIOS = process.env.KOIOS_URL ?? "https://preview.koios.rest/api/v1";
const MODEL_FILES = {
  "purchase-request-v1": "models/examples/purchase-request-v1.bpmn",
  "document-approval-choreography-v1": "models/document-approval-choreography-v1.bpmn",
};

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function koios(path, body) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${KOIOS}/${path}`, body
      ? { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }
      : { headers: { Accept: "application/json" } });
    if (response.ok) return response.json();
    if (attempt >= 4 || ![429, 500, 502, 503, 504].includes(response.status)) throw new Error(`Koios ${path} failed (${response.status}): ${await response.text()}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

describe.runIf(ENABLED)("generic validator run on Cardano Preview (from Koios)", () => {
  it("every step, signer, evidence commitment and wrong-wallet attempt checks out", async () => {
    const log = JSON.parse(readFileSync(LOG, "utf8"));
    const policies = [...new Set(log.entries.filter((e) => e.kind === "create").map((e) => e.policyId))];
    const policyId = process.env.GENERIC_POLICY ?? (policies.length === 1 ? policies[0] : null);
    if (!policyId) throw new Error(`The run log has ${policies.length} instances; set GENERIC_POLICY.`);
    const entries = log.entries.filter((e) => e.policyId === policyId);
    const modelId = entries[0]?.modelId;
    const modelFile = MODEL_FILES[modelId];
    if (!modelFile) throw new Error(`Unknown model ${modelId}.`);

    const checks = [];
    const check = (ok, text) => { checks.push({ ok: Boolean(ok), text }); };

    // 1. The model: the BPMN file, its hash, and the compiled table the page used.
    const bpmn = readFileSync(join(ROOT, modelFile));
    const compiled = compileModel(parseBpmn(bpmn.toString("utf8")));
    const model = { ...compiled, modelId, modelHash: sha256(bpmn) };
    const pageModel = JSON.parse(readFileSync(join(ROOT, `src/generic/models/${modelId}.json`), "utf8"));
    check(compiled.problems.length === 0, `${modelFile} compiles without problems`);
    check(pageModel.modelHash === model.modelHash, `model hash ${model.modelHash.slice(0, 16)}… = SHA-256 of ${modelFile}`);
    check(JSON.stringify(pageModel.transitions) === JSON.stringify(compiled.transitions) && JSON.stringify(pageModel.roles) === JSON.stringify(compiled.roles),
      "the page's compiled model equals a fresh compile of the BPMN file");

    // 2. All transactions of the thread token, confirmed.
    const tokenName = deriveGenericContract(model, { txHash: "00".repeat(32), outputIndex: 0 }).tokenUnit.slice(56);
    const assetTxs = await koios(`asset_txs?_asset_policy=${policyId}&_asset_name=${tokenName}&_history=true`);
    const hashes = assetTxs.map((tx) => tx.tx_hash);
    const infos = await koios("tx_info", { _tx_hashes: hashes, _inputs: true, _metadata: false, _assets: true, _withdrawals: false, _certs: false, _scripts: true, _bytecode: true });
    const [tip] = await koios("tip");
    check(hashes.length > 0 && infos.length === hashes.length && infos.every((i) => i.block_height != null), `${hashes.length} transactions hold the thread token, all in blocks`);

    // 3. The policy ID re-derives from the generic validator + compiled model + seed.
    let contract = null;
    let seed = null;
    for (const info of infos) for (const input of info.inputs ?? []) {
      const candidate = { txHash: input.tx_hash, outputIndex: input.tx_index };
      if (!contract && deriveGenericContract(model, candidate).policyId === policyId) { seed = candidate; contract = deriveGenericContract(model, candidate); }
    }
    check(contract, `policy ID ${policyId.slice(0, 16)}… = hash of generic_process applied to (seed ${seed ? `${seed.txHash.slice(0, 10)}…#${seed.outputIndex}` : "?"}, "PROCESS", compiled model)`);
    if (!contract) throw new Error(checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.text}`).join("\n"));

    // 4. The state chain read from the inline datums.
    const states = [];
    for (const info of infos) {
      const outs = (info.outputs ?? []).filter((o) => (o.asset_list ?? []).some((a) => a.policy_id === policyId));
      check(outs.length === 1, `${info.tx_hash.slice(0, 10)}…: exactly one output holds the token`);
      const out = outs[0];
      check(out?.payment_addr?.bech32 === contract.scriptAddress, `${info.tx_hash.slice(0, 10)}…: the token stays at the instance's script address`);
      if (out?.inline_datum?.bytes) states.push({ info, datum: decodeGenericDatum(out.inline_datum.bytes), fee: Number(info.fee ?? 0) });
    }
    states.sort((a, b) => a.datum.step - b.datum.step);
    const first = states[0]?.datum;
    check(first && first.step === 0 && first.state === model.initialState && first.latestEvidenceHash === "" && first.modelHash === model.modelHash,
      `step 0: state ${model.initialState}, model hash committed, no evidence`);
    check(first && first.participants.length === model.roles.length && new Set(first.participants).size === model.roles.length,
      `${model.roles.length} participants, all different keys (one per role)`);
    const mintTx = states[0]?.info;
    check(mintTx && (mintTx.inputs ?? []).some((i) => i.tx_hash === seed.txHash && i.tx_index === seed.outputIndex), "the creation transaction spends the seed UTxO (one-shot policy)");

    await Crypto.ready();
    const cbors = new Map((await koios("tx_cbor", { _tx_hashes: hashes })).map((row) => [row.tx_hash, row.cbor]));
    const signers = (hash) => {
      const tx = deserializeTx(cbors.get(hash));
      return {
        required: (tx.body().requiredSigners()?.toCore() ?? []).map(String),
        witnesses: (tx.witnessSet().vkeys()?.toCore() ?? []).map(([vkey]) => Ed25519PublicKey.fromHex(vkey).hash().hex()),
      };
    };

    const evidenceDir = process.env.GENERIC_EVIDENCE_DIR ?? join(dirname(LOG), "evidence");
    const files = existsSync(evidenceDir)
      ? new Map(readdirSync(evidenceDir).map((name) => [sha256(readFileSync(join(evidenceDir, name))), name]))
      : new Map();

    const rows = [{ step: 0, task: "Start process (mint thread token)", state: first.state, role: "", tx: states[0].info.tx_hash, fee: states[0].fee, evidence: "", time: states[0].info.block_time ?? states[0].info.tx_timestamp }];
    for (let i = 1; i < states.length; i++) {
      const prev = states[i - 1].datum;
      const cur = states[i].datum;
      const hash = states[i].info.tx_hash;
      const at = `step ${cur.step}`;
      const transition = model.transitions.find((t) => t.from === prev.state && t.to === cur.state);
      check(cur.step === prev.step + 1, `${at}: step counter +1`);
      check(transition, `${at}: ${prev.state} → ${cur.state} is a transition of the model${transition ? ` (${transition.taskId})` : ""}`);
      check(cur.instanceId === prev.instanceId && cur.modelHash === prev.modelHash && JSON.stringify(cur.participants) === JSON.stringify(prev.participants),
        `${at}: instance ID, model hash and participants unchanged`);
      if (!transition) continue;
      check(transition.evidenceRequired === (cur.latestEvidenceHash !== ""), `${at}: evidence ${transition.evidenceRequired ? "committed" : "not required, none committed"}`);
      const roleKey = cur.participants[model.roles.indexOf(transition.role)];
      const s = signers(hash);
      check(s.required.length === 1 && s.required[0] === roleKey, `${at}: required signer = ${transition.role} key ${roleKey.slice(0, 10)}…`);
      check(s.witnesses.includes(roleKey), `${at}: signed by the ${transition.role} key`);
      if (transition.evidenceRequired) {
        const entry = entries.find((e) => e.txHash === hash);
        const manifest = entry?.evidence?.manifest;
        check(manifest && sha256(canonicalizeManifest(manifest)) === cur.latestEvidenceHash, `${at}: run-log manifest hashes to the on-chain commitment ${cur.latestEvidenceHash.slice(0, 10)}…`);
        if (manifest) {
          check(manifest.processInstanceId === cur.instanceId && manifest.stepNumber === cur.step && manifest.taskId === transition.taskId && manifest.submittedBy === transition.role,
            `${at}: manifest names this instance, step, task and role`);
          if (files.size) check(files.has(manifest.fileHash), `${at}: evidence file ${manifest.fileName} present and its SHA-256 matches the manifest`);
        }
      }
      rows.push({ step: cur.step, task: transition.label ?? transition.taskId, state: cur.state, role: transition.role, tx: hash, fee: states[i].fee, evidence: cur.latestEvidenceHash, time: states[i].info.block_time ?? states[i].info.tx_timestamp });
    }
    const last = states.at(-1).datum;
    check((compiled.terminalStates ?? []).includes(last.state), `the instance ends in terminal state ${last.state}`);

    // 5. Wrong-wallet attempts recorded by the page: refused, and never on chain.
    const attempts = entries.filter((e) => e.kind === "wrong-wallet").map((e) => e.wrongWallet);
    if (attempts.length) {
      const status = await koios("tx_status", { _tx_hashes: attempts.map((a) => a.bodyHash) });
      for (const [n, a] of attempts.entries()) {
        const onChain = status.find((row) => row.tx_hash === a.bodyHash)?.num_confirmations != null;
        check(/^Rejected/.test(a.outcome) && !a.acceptedTxHash && !onChain && a.connectedKey !== a.roleKey,
          `wrong wallet ${n + 1}: ${a.taskId} in state ${a.state} signed by ${a.connectedKey.slice(0, 10)}… instead of the ${a.requiredRole} ${a.roleKey.slice(0, 10)}…: ${a.outcome}, not on chain`);
      }
    }

    const fees = rows.reduce((sum, r) => sum + r.fee, 0);
    const failed = checks.filter((c) => !c.ok);
    const iso = (t) => (t ? new Date(t * 1000).toISOString().replace(".000", "") : "");
    const md = [
      `# Generic validator run on Cardano Preview: verification`,
      "",
      `Checked ${new Date().toISOString()} from Koios (${KOIOS}), tip block ${tip.block_no}. **${checks.length - failed.length}/${checks.length} checks passed.**`,
      "",
      `- Model: \`${modelFile}\` (hash \`${model.modelHash}\`), roles ${model.roles.join(", ")}`,
      `- Policy ID (process ID): \`${policyId}\``,
      `- Script address: \`${contract.scriptAddress}\``,
      `- Seed UTxO: \`${seed.txHash}#${seed.outputIndex}\``,
      `- Participants: ${model.roles.map((r, i) => `${r} \`${first.participants[i]}\``).join(", ")}`,
      `- Transactions: ${rows.length}, total fees ${(fees / 1e6).toFixed(6)} tADA`,
      `- Evidence files checked against the manifests: ${files.size ? `\`${relative(ROOT, resolve(evidenceDir)).replace(/\\/g, "/")}\`` : "none (no evidence folder)"}`,
      "",
      "| Step | Task | State after | Signed by | Transaction | Fee (tADA) | Evidence commitment | Block time (UTC) |",
      "|---|---|---|---|---|---|---|---|",
      ...rows.map((r) => `| ${r.step} | ${r.task} | ${r.state} | ${r.role} | \`${r.tx}\` | ${(r.fee / 1e6).toFixed(6)} | ${r.evidence ? `\`${r.evidence.slice(0, 16)}…\`` : ""} | ${iso(r.time)} |`),
      "",
      attempts.length ? "## Wrong-wallet attempts\n\n| Task | State | Required | Signed by | Evaluator | Node | Outcome |\n|---|---|---|---|---|---|---|\n" +
        attempts.map((a) => `| ${a.taskId} | ${a.state} | ${a.requiredRole} \`${a.roleKey.slice(0, 16)}…\` | \`${a.connectedKey.slice(0, 16)}…\` | ${a.evaluator} | ${a.node} | **${a.outcome}** |`).join("\n") + "\n" : "",
      "## Checks",
      "",
      ...checks.map((c) => `- ${c.ok ? "PASS" : "**FAIL**"} ${c.text}`),
      "",
    ].join("\n");
    writeFileSync(join(dirname(LOG), "verify.md"), md);
    writeFileSync(join(dirname(LOG), "verify.json"), JSON.stringify({ checkedAt: new Date().toISOString(), policyId, modelFile, modelHash: model.modelHash, scriptAddress: contract.scriptAddress, seed, participants: first.participants, rows, attempts, feesLovelace: fees, checks }, null, 2));
    console.log(md);
    expect(failed.map((c) => c.text)).toEqual([]);
  }, 120_000);
});
