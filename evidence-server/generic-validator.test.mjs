/**
 * The generic validator (onchain/validators/generic_process.ak) run against real transactions,
 * offline: each BPMN model is compiled, applied to the one generic script, and a whole process
 * instance is built with Mesh and evaluated by Scalus, the same Plutus evaluator Yaci DevKit
 * uses. No model-specific Aiken code exists; only the applied model parameter differs.
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pubKeyAddress } from "@meshsdk/common";
import {
  OfflineEvaluatorScalus, deserializeTx, fromTxUnspentOutput, serializeAddressObj,
  TransactionId, TransactionInput, TransactionUnspentOutput,
} from "@meshsdk/core-cst";
import { MeshTxBuilder } from "@meshsdk/transaction";
import { compileModel, parseBpmn } from "./bpmn-model.mjs";
import {
  buildExecuteTaskRedeemer, buildGenericDatum, buildStartProcessRedeemer, decodeGenericDatum,
  deriveGenericContract, genericSigner, initialGenericDatum, nextGenericDatum,
} from "../src/cardano/generic-contract.ts";

const PAYER = "11".repeat(28);
const ADDRESS = serializeAddressObj(pubKeyAddress(PAYER), 0);
const KEYS = ["a1", "a2", "a3", "a4", "a5"].map((b) => b.repeat(28));
const EVIDENCE = "e0".repeat(32);

async function load(file) {
  const bytes = await readFile(new URL(`../${file}`, import.meta.url));
  const compiled = compileModel(parseBpmn(bytes.toString("utf8")));
  expect(compiled.problems).toEqual([]);
  return { ...compiled, modelHash: createHash("sha256").update(bytes).digest("hex") };
}

/** A tiny ledger: wallet funds plus every output of the transactions built so far. */
function devnet() {
  let ledger = [
    { input: { txHash: "aa".repeat(32), outputIndex: 0 }, output: { address: ADDRESS, amount: [{ unit: "lovelace", quantity: "500000000" }] } },
    { input: { txHash: "bb".repeat(32), outputIndex: 0 }, output: { address: ADDRESS, amount: [{ unit: "lovelace", quantity: "10000000" }] } },
  ];
  const fetcher = { fetchUTxOs: async (hash, index) => ledger.filter((u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index)) };
  const evaluator = new OfflineEvaluatorScalus(fetcher, "preview");
  const builder = () => new MeshTxBuilder({ fetcher, evaluator, network: "preview" });
  const apply = (txHex) => {
    const tx = deserializeTx(txHex);
    const spent = new Set(tx.body().inputs().values().map((i) => `${i.transactionId()}#${i.index()}`));
    ledger = ledger.filter((u) => !spent.has(`${u.input.txHash}#${u.input.outputIndex}`));
    ledger.push(...tx.body().outputs().map((o, i) => fromTxUnspentOutput(new TransactionUnspentOutput(new TransactionInput(TransactionId(tx.getId()), BigInt(i)), o))));
  };
  return { builder, apply, wallet: () => ledger.filter((u) => u.output.address === ADDRESS), ledger: () => ledger, evaluator };
}

async function startInstance(net, model) {
  const [seed, collateral] = net.wallet();
  const contract = deriveGenericContract(model, seed.input);
  const datum = initialGenericDatum(model, "c0".repeat(32), KEYS.slice(0, model.roles.length));
  const tx = await net.builder()
    .mintPlutusScriptV3().mint("1", contract.policyId, contract.tokenUnit.slice(56))
    .mintingScript(contract.script.code).mintRedeemerValue(buildStartProcessRedeemer())
    .txIn(seed.input.txHash, seed.input.outputIndex, seed.output.amount, seed.output.address)
    .txOut(contract.scriptAddress, [{ unit: "lovelace", quantity: "3000000" }, { unit: contract.tokenUnit, quantity: "1" }])
    .txOutInlineDatumValue(buildGenericDatum(datum))
    .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
    .changeAddress(ADDRESS).selectUtxosFrom([collateral])
    .complete();
  net.apply(tx);
  return { contract, datum };
}

/** Builds (and so evaluates) one task transaction; `override` lets a test break one rule. */
async function runTask(net, model, instance, taskId, override = {}) {
  const state = net.ledger().find((u) => u.output.amount.some((a) => a.unit === instance.contract.tokenUnit));
  const current = decodeGenericDatum(state.output.plutusData);
  const evidence = override.evidence ?? (model.transitions.find((t) => t.taskId === taskId)?.evidenceRequired ? EVIDENCE : "");
  const next = override.next ?? nextGenericDatum(model, current, taskId, evidence);
  const signer = override.signer ?? genericSigner(model, current, taskId);
  const [collateral] = net.wallet();
  const tx = await net.builder()
    .spendingPlutusScriptV3()
    .txIn(state.input.txHash, state.input.outputIndex, state.output.amount, state.output.address)
    .txInInlineDatumPresent().txInRedeemerValue(buildExecuteTaskRedeemer(taskId, evidence))
    .txInScript(instance.contract.script.code)
    .txOut(instance.contract.scriptAddress, state.output.amount)
    .txOutInlineDatumValue(buildGenericDatum(next))
    .requiredSignerHash(signer)
    .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
    .changeAddress(ADDRESS).selectUtxosFrom(net.wallet())
    .complete();
  net.apply(tx);
  const after = net.ledger().find((u) => u.output.amount.some((a) => a.unit === instance.contract.tokenUnit));
  return decodeGenericDatum(after.output.plutusData);
}

const cases = [
  { file: "models/document-approval-v1.bpmn", path: ["submit_document", "start_review", "request_revision", "resubmit_document", "start_review", "approve_document", "archive_document"], end: "archived" },
  { file: "models/document-approval-choreography-v1.bpmn", path: ["submit_document", "start_review", "approve_document", "archive_document"], end: "archived" },
  { file: "models/examples/purchase-request-v1.bpmn", path: ["submit_request", "approve_request", "place_order", "confirm_delivery"], end: "closed" },
  { file: "models/examples/purchase-request-v1.bpmn", path: ["submit_request", "reject_request"], end: "rejected" },
];

describe("generic validator, whole instances evaluated by Scalus", () => {
  for (const c of cases) {
    it(`${c.file}: ${c.path.join(" → ")}`, async () => {
      const model = await load(c.file);
      const net = devnet();
      const instance = await startInstance(net, model);
      let datum = instance.datum;
      for (const task of c.path) datum = await runTask(net, model, instance, task);
      expect(datum).toMatchObject({ state: c.end, step: c.path.length, modelHash: model.modelHash });
    }, 60_000);
  }

  it("uses one validator code for every model; only the parameter changes the policy ID", async () => {
    const seed = { txHash: "aa".repeat(32), outputIndex: 0 };
    const ids = await Promise.all(cases.slice(0, 3).map(async (c) => deriveGenericContract(await load(c.file), seed).policyId));
    expect(new Set(ids).size).toBe(3);
    // The same model and seed always give the same policy ID, so anyone can recompute it from the BPMN file.
    expect(deriveGenericContract(await load(cases[2].file), seed).policyId).toBe(ids[2]);
  });
});

describe("generic validator rejects what the model forbids", () => {
  async function started(file = "models/examples/purchase-request-v1.bpmn") {
    const model = await load(file);
    const net = devnet();
    return { model, net, instance: await startInstance(net, model) };
  }

  it("a task that is not enabled in the current state", async () => {
    const { model, net, instance } = await started();
    const next = { ...instance.datum, state: "ordered", step: 1, latestEvidenceHash: EVIDENCE };
    await expect(runTask(net, model, instance, "place_order", { next, signer: KEYS[2], evidence: EVIDENCE })).rejects.toThrow(/script evaluation failed/);
  }, 60_000);

  it("a task from another model", async () => {
    const { model, net, instance } = await started();
    const next = { ...instance.datum, state: "submitted", step: 1, latestEvidenceHash: EVIDENCE };
    await expect(runTask(net, model, instance, "submit_document", { next, signer: KEYS[0], evidence: EVIDENCE })).rejects.toThrow(/script evaluation failed/);
  }, 60_000);

  it("a signer who does not hold the task's role", async () => {
    const { model, net, instance } = await started();
    await expect(runTask(net, model, instance, "submit_request", { signer: KEYS[1] })).rejects.toThrow(/script evaluation failed/);
  }, 60_000);

  it("a task that needs evidence but carries none", async () => {
    const { model, net, instance } = await started();
    const next = { ...instance.datum, state: "submitted", step: 1 };
    await expect(runTask(net, model, instance, "submit_request", { next, evidence: "" })).rejects.toThrow(/script evaluation failed/);
  }, 60_000);

  it("a next state that differs from the model's", async () => {
    const { model, net, instance } = await started();
    await runTask(net, model, instance, "submit_request");
    const next = { ...instance.datum, state: "closed", step: 2, latestEvidenceHash: EVIDENCE };
    await expect(runTask(net, model, instance, "approve_request", { next })).rejects.toThrow(/script evaluation failed/);
  }, 60_000);

  it("leaving an end state", async () => {
    const { model, net, instance } = await started();
    await runTask(net, model, instance, "submit_request");
    await runTask(net, model, instance, "reject_request");
    const next = { ...instance.datum, state: "approved", step: 3, latestEvidenceHash: EVIDENCE };
    await expect(runTask(net, model, instance, "approve_request", { next, signer: KEYS[1], evidence: EVIDENCE })).rejects.toThrow(/script evaluation failed/);
  }, 60_000);
});
