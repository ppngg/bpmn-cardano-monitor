/**
 * The generic validator on a running Yaci DevKit devnet: a real cardano-node applies the full
 * ledger rules (fees, collateral, minimum UTxO, script size, signatures) to every transaction.
 * Three instances of two different BPMN models run on the one validator, each role signing with
 * its own key, followed by forbidden steps that are submitted with fixed script budgets so that
 * the node itself (not an evaluator) has to refuse them.
 *
 * Skipped in `npm test`. Run with `npm run devkit:generic` while the devnet runs (DEVKIT_RUN.md).
 * Writes the measured hashes, fees, sizes and budgets to devkit-runs/generic-<time>.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deserializeTx, resolvePaymentKeyHash } from "@meshsdk/core-cst";
import { MeshTxBuilder } from "@meshsdk/transaction";
import { MeshWallet } from "@meshsdk/wallet";
import { compileModel, parseBpmn } from "./bpmn-model.mjs";
import { YaciBuilderFetcher, YaciDevkitClient } from "../src/cardano/yaci.ts";
import {
  buildExecuteTaskRedeemer, buildGenericDatum, buildStartProcessRedeemer, decodeGenericDatum,
  deriveGenericContract, genericSigner, initialGenericDatum, nextGenericDatum,
} from "../src/cardano/generic-contract.ts";

const enabled = process.env.npm_lifecycle_event === "devkit:generic" || Boolean(process.env.YACI_STORE_URL);
const storeUrl = process.env.YACI_STORE_URL ?? "http://localhost:8080/api/v1";
const adminUrl = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
const EVIDENCE = (label) => createHash("sha256").update(`generic-devkit evidence ${label}`).digest("hex");
const FIXED_BUDGET = { mem: 1_000_000, steps: 400_000_000 };

const runs = [
  { name: "purchase request, delivered", file: "models/examples/purchase-request-v1.bpmn",
    path: ["submit_request", "approve_request", "place_order", "confirm_delivery"], end: "closed" },
  { name: "purchase request, rejected", file: "models/examples/purchase-request-v1.bpmn",
    path: ["submit_request", "reject_request"], end: "rejected" },
  { name: "document approval (choreography), revision loop", file: "models/document-approval-choreography-v1.bpmn",
    path: ["submit_document", "start_review", "request_revision", "resubmit_document", "start_review", "approve_document", "archive_document"], end: "archived" },
];

describe.skipIf(!enabled)("generic validator on Yaci DevKit (live devnet)", () => {
  const client = new YaciDevkitClient(storeUrl, adminUrl);
  const fetcher = new YaciBuilderFetcher(client);
  const report = { network: "yaci-devkit", startedAt: new Date().toISOString(), instances: [], rejected: [] };
  const keys = new Map(); // role name -> { wallet, address, keyHash }

  async function load(file) {
    const bytes = await readFile(new URL(`../${file}`, import.meta.url));
    const model = compileModel(parseBpmn(bytes.toString("utf8")));
    expect(model.problems).toEqual([]);
    return { ...model, modelHash: createHash("sha256").update(bytes).digest("hex"), file };
  }

  /**
   * DevKit faucet: the admin top-up API, or, if that fails (yaci-cli 0.12.0 with cardano-node
   * 11 cannot read the cost models it needs to build a top-up), a plain transfer from DevKit's
   * own pre-funded account #19 (the devnet's documented default test mnemonic).
   */
  let faucet;
  async function fund(address) {
    try {
      await client.topup(address, 1_000);
      await client.topup(address, 10);
      return;
    } catch { /* fall through to the transfer */ }
    // Any of the devnet's 20 pre-funded accounts that still holds enough.
    let from, utxos;
    for (let index = 19; index >= 0 && !from; index--) {
      faucet = new MeshWallet({ networkId: 0, accountIndex: index, key: { type: "mnemonic", words: [...Array(23).fill("test"), "sauce"] } });
      await faucet.init();
      const address = await faucet.getChangeAddress();
      const found = await client.fetchAddressUTxOs(address);
      if (found.reduce((sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0), 0n) > 1_100_000_000n) {
        from = address;
        utxos = found;
      }
    }
    if (!from) throw new Error("No pre-funded DevKit account has 1,100 ADA left; reset the devnet.");
    client.remember(utxos);
    const unsigned = await new MeshTxBuilder({ fetcher, evaluator: null })
      .txOut(address, [{ unit: "lovelace", quantity: "1000000000" }])
      .txOut(address, [{ unit: "lovelace", quantity: "10000000" }])
      .changeAddress(from).selectUtxosFrom(utxos).complete();
    const hash = await client.submitTx(await faucet.signTx(unsigned, true, true));
    await client.waitForConfirmation(hash);
  }

  async function account(role) {
    if (keys.has(role)) return keys.get(role);
    const wallet = new MeshWallet({ networkId: 0, key: { type: "cli", payment: `5820${randomBytes(32).toString("hex")}` } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    await fund(address);
    for (let i = 0; i < 30 && (await client.fetchAddressUTxOs(address)).length < 2; i++) await new Promise((r) => setTimeout(r, 1_000));
    const entry = { wallet, address, keyHash: resolvePaymentKeyHash(address) };
    keys.set(role, entry);
    return entry;
  }

  // Inputs of our own confirmed transactions: the indexer can list them for a moment longer.
  const spent = new Set();

  async function funds(entry) {
    const utxos = (await client.fetchAddressUTxOs(entry.address)).filter((u) => !spent.has(`${u.input.txHash}#${u.input.outputIndex}`));
    const ada = (u) => u.output.amount.length === 1 && u.output.amount[0].unit === "lovelace";
    const collateral = utxos.filter(ada).sort((a, b) => Number(BigInt(a.output.amount[0].quantity) - BigInt(b.output.amount[0].quantity)))[0];
    const spendable = utxos.filter((u) => u !== collateral);
    client.remember(utxos);
    return { collateral, spendable };
  }

  const builder = (evaluate = true) => new MeshTxBuilder({ fetcher, submitter: fetcher, evaluator: evaluate ? client : null });

  async function signSubmit(entry, unsigned) {
    const signed = await entry.wallet.signTx(unsigned, true, true);
    const started = performance.now();
    const hash = await client.submitTx(signed);
    await client.waitForConfirmation(hash);
    const tx = deserializeTx(unsigned);
    for (const input of tx.body().inputs().values()) spent.add(`${input.transactionId()}#${input.index()}`);
    const budgets = (tx.witnessSet().redeemers()?.values() ?? []).map((r) => ({ mem: Number(r.exUnits().mem()), steps: Number(r.exUnits().steps()) }));
    return { txHash: hash, feeLovelace: String(tx.body().fee()), sizeBytes: signed.length / 2, budgets,
      requiredSigners: (tx.body().requiredSigners()?.values() ?? []).map((s) => s.toCbor().slice(-56)),
      submitToConfirmMs: Math.round(performance.now() - started) };
  }

  async function stateOf(contract) {
    const [state] = await client.fetchAddressUTxOs(contract.scriptAddress, contract.tokenUnit);
    client.remember([state]);
    return state;
  }

  async function taskTx(model, contract, taskId, signerEntry, override = {}) {
    const state = await stateOf(contract);
    const current = decodeGenericDatum(state.output.plutusData);
    const t = model.transitions.find((x) => x.taskId === taskId);
    const evidence = override.evidence ?? (t?.evidenceRequired ? EVIDENCE(`${contract.policyId}/${current.step + 1}`) : "");
    const next = override.next ?? nextGenericDatum(model, current, taskId, evidence);
    const { collateral, spendable } = await funds(signerEntry);
    return builder(!override.fixedBudget)
      .spendingPlutusScriptV3()
      .txIn(state.input.txHash, state.input.outputIndex, state.output.amount, state.output.address)
      .txInInlineDatumPresent()
      .txInRedeemerValue(buildExecuteTaskRedeemer(taskId, evidence), "Mesh", override.fixedBudget ? FIXED_BUDGET : undefined)
      .txInScript(contract.script.code)
      .txOut(contract.scriptAddress, state.output.amount)
      .txOutInlineDatumValue(buildGenericDatum(next))
      .requiredSignerHash(override.signer ?? signerEntry.keyHash)
      .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
      .changeAddress(signerEntry.address).selectUtxosFrom(spendable)
      .complete();
  }

  const instances = [];

  for (const run of runs) {
    it(`runs ${run.name}`, async () => {
      const model = await load(run.file);
      const participants = [];
      for (const role of model.roles) participants.push(await account(`${model.modelId}:${role}`)); // one at a time: each spends the faucet
      const creator = participants[0];
      const { collateral, spendable } = await funds(creator);
      const seed = spendable[0];
      const contract = deriveGenericContract(model, seed.input);
      const datum = initialGenericDatum(model, randomBytes(32).toString("hex"), participants.map((p) => p.keyHash));
      const unsigned = await builder()
        .mintPlutusScriptV3().mint("1", contract.policyId, contract.tokenUnit.slice(56))
        .mintingScript(contract.script.code).mintRedeemerValue(buildStartProcessRedeemer())
        .txIn(seed.input.txHash, seed.input.outputIndex, seed.output.amount, seed.output.address)
        .txOut(contract.scriptAddress, [{ unit: "lovelace", quantity: "3000000" }, { unit: contract.tokenUnit, quantity: "1" }])
        .txOutInlineDatumValue(buildGenericDatum(datum))
        .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
        .changeAddress(creator.address).selectUtxosFrom(spendable.slice(1))
        .complete();
      const steps = [{ step: 0, task: "start", state: model.initialState, signer: creator.keyHash, ...(await signSubmit(creator, unsigned)) }];

      for (const taskId of run.path) {
        const current = decodeGenericDatum((await stateOf(contract)).output.plutusData);
        const signerKey = genericSigner(model, current, taskId);
        const entry = participants.find((p) => p.keyHash === signerKey);
        const result = await signSubmit(entry, await taskTx(model, contract, taskId, entry));
        const after = decodeGenericDatum((await stateOf(contract)).output.plutusData);
        steps.push({ step: after.step, task: taskId, state: after.state, signer: entry.keyHash, evidenceHash: after.latestEvidenceHash || null, ...result });
      }

      // Invariants, read back from the devnet's indexer.
      const final = decodeGenericDatum((await stateOf(contract)).output.plutusData);
      expect(final).toMatchObject({ state: run.end, step: run.path.length, modelHash: model.modelHash, instanceId: datum.instanceId });
      expect(final.participants).toEqual(participants.map((p) => p.keyHash));
      expect(new Set(participants.map((p) => p.keyHash)).size).toBe(model.roles.length);
      for (const s of steps.slice(1)) {
        expect(s.requiredSigners).toEqual([s.signer]);
        const t = model.transitions.find((x) => x.taskId === s.task);
        expect(s.signer).toBe(participants[model.roles.indexOf(t.role)].keyHash);
        expect(s.state).toBe(t.to);
      }
      const history = await client.fetchAssetTxs(contract.policyId, contract.tokenUnit.slice(56));
      expect(history.map((h) => h.tx_hash).sort()).toEqual(steps.map((s) => s.txHash).sort());
      // Anyone with the BPMN file and the seed recomputes the same policy ID.
      expect(deriveGenericContract(await load(run.file), seed.input).policyId).toBe(contract.policyId);

      instances.push({ model, contract, participants });
      report.instances.push({ run: run.name, modelFile: run.file, modelId: model.modelId, modelHash: model.modelHash,
        policyId: contract.policyId, scriptBytes: contract.script.code.length / 2,
        roles: Object.fromEntries(model.roles.map((r, i) => [r, participants[i].keyHash])),
        totalFeesLovelace: String(steps.reduce((sum, s) => sum + BigInt(s.feeLovelace), 0n)), steps });
    }, 300_000);
  }

  // Forbidden steps, submitted with fixed budgets (no evaluator) so the node has to refuse them.
  const attempts = [
    { name: "task of another model", run: 0, task: "approve_document", signerRole: 1, nextState: "approved" },
    { name: "task not enabled in the current state", run: 2, task: "start_review", signerRole: 1, nextState: "under_review", note: "instance is archived" },
    { name: "signer without the task's role", run: 1, task: "approve_request", signerRole: 0, nextState: "approved", note: "instance is rejected" },
  ];

  it("refuses forbidden steps on the devnet", async () => {
    // A fresh purchase-request instance at "submitted" gives a live target for the role check.
    const live = await (async () => {
      // Fresh role keys, so this instance's transactions start from faucet outputs.
      const { model } = instances[0];
      const participants = [];
      for (const role of model.roles) participants.push(await account(`live:${role}`));
      const creator = participants[0];
      const { collateral, spendable } = await funds(creator);
      const seed = spendable[0];
      const contract = deriveGenericContract(model, seed.input);
      const datum = initialGenericDatum(model, randomBytes(32).toString("hex"), participants.map((p) => p.keyHash));
      await signSubmit(creator, await builder()
        .mintPlutusScriptV3().mint("1", contract.policyId, contract.tokenUnit.slice(56))
        .mintingScript(contract.script.code).mintRedeemerValue(buildStartProcessRedeemer())
        .txIn(seed.input.txHash, seed.input.outputIndex, seed.output.amount, seed.output.address)
        .txOut(contract.scriptAddress, [{ unit: "lovelace", quantity: "3000000" }, { unit: contract.tokenUnit, quantity: "1" }])
        .txOutInlineDatumValue(buildGenericDatum(datum))
        .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
        .changeAddress(creator.address).selectUtxosFrom(spendable.slice(1)).complete());
      await signSubmit(creator, await taskTx(model, contract, "submit_request", creator));
      return { model, contract, participants };
    })();
    const targets = [instances[0], instances[2], live];
    const cases = [
      { name: "task from another model (approve_document on purchase request)", target: targets[0], task: "approve_document", signer: 1, state: "approved" },
      { name: "task not enabled in the current state (start_review on archived instance)", target: targets[1], task: "start_review", signer: 1, state: "under_review" },
      { name: "signer without the task's role (requester approves own request)", target: targets[2], task: "approve_request", signer: 0, state: "approved" },
      { name: "required evidence missing (approver approves without evidence)", target: targets[2], task: "approve_request", signer: 1, state: "approved", evidence: "" },
    ];
    for (const c of cases) {
      const { model, contract, participants } = c.target;
      const entry = participants[c.signer];
      const current = decodeGenericDatum((await stateOf(contract)).output.plutusData);
      const evidence = c.evidence ?? EVIDENCE("forbidden");
      const next = { ...current, state: c.state, step: current.step + 1, latestEvidenceHash: evidence };
      const unsigned = await taskTx(model, contract, c.task, entry, { next, evidence, fixedBudget: true });
      const signed = await entry.wallet.signTx(unsigned, true, true);
      let outcome;
      try { outcome = `accepted ${await client.submitTx(signed)}`; } catch (error) { outcome = String(error.message ?? error); }
      // The node's message embeds the whole script; keep the error class and the validator verdict.
      const kind = outcome.match(/ValidationTagMismatch[^"]*?PlutusFailure|MissingVKeyWitnesses\w*|ScriptIntegrityHashMismatch/)?.[0];
      report.rejected.push({ attempt: c.name, policyId: contract.policyId, stateBefore: current.state,
        outcome: outcome.startsWith("accepted") ? outcome : `rejected by the node: ${kind ?? outcome.slice(0, 300)}` });
      expect(outcome).toMatch(/rejected/);
      // The state UTxO is untouched.
      expect(decodeGenericDatum((await stateOf(contract)).output.plutusData)).toEqual(current);
    }
  }, 300_000);

  it("writes the run report", () => {
    mkdirSync("devkit-runs", { recursive: true });
    const file = process.env.DEVKIT_REPORT ?? `devkit-runs/generic-${report.startedAt.replace(/[:.]/g, "-")}.json`;
    writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
    console.log(`Report written to ${file}`);
  });
});
