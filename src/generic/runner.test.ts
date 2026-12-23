/**
 * GenericRunner (the generic-validator Preview page's transaction logic) against a small in-memory
 * chain, with Scalus evaluating every script. With GENERIC_PREVIEW_EVAL=1 the same transactions are
 * also evaluated by the public Preview node's evaluator (Koios /ogmios) with Preview's current
 * protocol parameters; nothing is signed or submitted there.
 */
import { describe, expect, it } from "vitest";
import { pubKeyAddress, type UTxO } from "@meshsdk/common";
import {
  OfflineEvaluatorScalus, deserializeTx, fromTxUnspentOutput, serializeAddressObj,
  TransactionId, TransactionInput, TransactionUnspentOutput,
} from "@meshsdk/core-cst";
import { BrowserKoiosClient, type KoiosTxInfo, type KoiosTxOutput } from "../cardano/koios";
import { KoiosBuilderFetcher } from "../cardano/koios-fetcher";
import { GenericRunner, type ModelEntry } from "./runner";
import purchaseRequest from "./models/purchase-request-v1.json";
import choreography from "./models/document-approval-choreography-v1.json";

const KOIOS = "https://preview.koios.rest/api/v1";
const LIVE = process.env.GENERIC_PREVIEW_EVAL === "1";
const KEYS = ["a1", "a2", "a3", "a4"].map((b) => b.repeat(28));
const addressOf = (key: string) => serializeAddressObj(pubKeyAddress(key), 0);

function toKoios(utxo: UTxO): KoiosTxOutput {
  return {
    payment_addr: { bech32: utxo.output.address },
    tx_hash: utxo.input.txHash,
    tx_index: utxo.input.outputIndex,
    value: utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    asset_list: utxo.output.amount.filter((a) => a.unit !== "lovelace").map((a) => ({ policy_id: a.unit.slice(0, 56), asset_name: a.unit.slice(56), quantity: a.quantity })),
    inline_datum: utxo.output.plutusData ? { bytes: utxo.output.plutusData } : null,
  };
}

/** One shared ledger; each participant has its own funded address, collateral and "wallet". */
function chain(live = false) {
  let ledger: UTxO[] = [];
  const infos: KoiosTxInfo[] = [];
  const assetTxs = new Map<string, string[]>();
  let n = 0;
  for (const key of KEYS) {
    for (const quantity of ["50000000", "5000000"]) {
      ledger.push({ input: { txHash: (++n).toString(16).padStart(64, "0"), outputIndex: 0 }, output: { address: addressOf(key), amount: [{ unit: "lovelace", quantity }] } });
    }
  }
  const lookup = { fetchUTxOs: async (hash: string, index?: number) => ledger.filter((u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index)) };
  const scalus = new OfflineEvaluatorScalus(lookup as unknown as ConstructorParameters<typeof OfflineEvaluatorScalus>[0], "preview");
  const koios = new BrowserKoiosClient(KOIOS);
  const evaluate = (tx: string) => (live ? koios.evaluateTx(tx, ledger) : scalus.evaluateTx(tx));
  const apply = (txHex: string) => {
    const tx = deserializeTx(txHex);
    const spentKeys = new Set(tx.body().inputs().values().map((i) => `${i.transactionId()}#${i.index()}`));
    const spent = ledger.filter((u) => spentKeys.has(`${u.input.txHash}#${u.input.outputIndex}`));
    const outputs = tx.body().outputs().map((o, i) => fromTxUnspentOutput(new TransactionUnspentOutput(new TransactionInput(TransactionId(tx.getId()), BigInt(i)), o)));
    ledger = ledger.filter((u) => !spent.includes(u)).concat(outputs);
    infos.push({ tx_hash: tx.getId(), block_time: 1_800_000_000 + infos.length, inputs: spent.map(toKoios), outputs: outputs.map(toKoios) });
    for (const unit of new Set([...spent, ...outputs].flatMap((u) => u.output.amount.map((a) => a.unit)).filter((u) => u !== "lovelace"))) {
      assetTxs.set(unit, [...(assetTxs.get(unit) ?? []), tx.getId()]);
    }
    return tx.getId();
  };
  const liveFetcher = new KoiosBuilderFetcher(KOIOS);
  const fetcher = Object.assign(Object.create(null), {
    ...lookup,
    remember: () => {},
    ...(live ? { fetchProtocolParameters: (e?: number) => liveFetcher.fetchProtocolParameters(e), fetchCostModels: (e?: number) => liveFetcher.fetchCostModels(e) } : {}),
  });
  const reader = {
    evaluateTx: evaluate,
    fetchAddressUTxOs: async (address: string, asset?: string) => ledger.filter((u) => u.output.address === address && (!asset || u.output.amount.some((a) => a.unit === asset))),
    fetchAssetTxs: async (policy: string, name: string) => (assetTxs.get(policy + name) ?? []).map((tx_hash) => ({ tx_hash })),
    fetchTxInfo: async (hashes: string[]) => infos.filter((info) => hashes.includes(info.tx_hash)),
    waitForConfirmation: async () => {},
    // The node runs phase-2 validation; a failing script means the transaction is refused.
    submitTx: async (tx: string) => {
      try { await scalus.evaluateTx(tx); } catch (error) { throw new Error(`ValidationTagMismatch (IsValid True) ${String(error)}`); }
      return apply(tx);
    },
  };
  const net = { reader, fetcher } as unknown as ConstructorParameters<typeof GenericRunner>[0];
  const connect = (key: string) => {
    const mine = () => ledger.filter((u) => u.output.address === addressOf(key));
    return new GenericRunner(net, {
      address: addressOf(key),
      paymentKeyHash: key,
      wallet: {
        getUtxos: async () => mine(),
        getCollateral: async () => mine().filter((u) => u.output.amount.length === 1 && u.output.amount[0].quantity === "5000000").slice(0, 1),
        signTx: async (tx) => tx,
        submitTx: async (tx) => reader.submitTx(tx),
      },
    });
  };
  return { connect, ledger: () => ledger };
}

const purchase = purchaseRequest as ModelEntry;
const evidence = (i: number) => i.toString(16).padStart(2, "0").repeat(32);

async function runPath(live: boolean) {
  const net = chain(live);
  const [requester, approver, buyer] = KEYS;
  const created = await net.connect(requester).prepareCreate(purchase, [requester, approver, buyer]);
  expect(created.scripts.map((s) => s.purpose)).toEqual(["mint"]);
  await net.connect(requester).signAndSubmit(created);
  const pointer = created.pointer;
  const fees = [Number(created.feeLovelace)];
  const steps: Array<[string, string]> = [[requester, "submit_request"], [approver, "approve_request"], [buyer, "place_order"], [requester, "confirm_delivery"]];
  for (const [i, [key, task]] of steps.entries()) {
    const runner = net.connect(key);
    const view = (await runner.read(purchase, pointer))!;
    const needs = purchase.transitions.find((t) => t.taskId === task)!.evidenceRequired;
    const tx = await runner.prepareTask(purchase, view, task, needs ? evidence(i + 1) : "");
    expect(tx.scripts.map((s) => s.purpose)).toEqual(["spend"]);
    fees.push(Number(tx.feeLovelace));
    await runner.signAndSubmit(tx);
  }
  return { net, pointer, fees };
}

describe("generic validator page logic (GenericRunner)", () => {
  it("runs the purchase-request path with one account per role, and reads it back from the chain", async () => {
    const { net, pointer, fees } = await runPath(false);
    const runner = net.connect(KEYS[0]);
    const view = await runner.read(purchase, pointer);
    expect(view?.datum).toMatchObject({ state: "closed", step: 4, participants: KEYS.slice(0, 3), latestEvidenceHash: "" });
    const history = await runner.history(purchase, pointer);
    expect(history.map((row) => [row.step, row.state])).toEqual([[0, "draft"], [1, "submitted"], [2, "approved"], [3, "ordered"], [4, "closed"]]);
    expect(await runner.locate(purchase, pointer.policyId)).toEqual(pointer);
    expect(fees.every((fee) => fee > 150_000 && fee < 600_000)).toBe(true);
  });

  it("refuses to build a task for an account that is not the role's participant", async () => {
    const net = chain();
    const created = await net.connect(KEYS[0]).prepareCreate(purchase, KEYS.slice(0, 3));
    await net.connect(KEYS[0]).signAndSubmit(created);
    const approver = net.connect(KEYS[1]);
    const view = (await approver.read(purchase, created.pointer))!;
    await expect(approver.prepareTask(purchase, view, "submit_request", evidence(1))).rejects.toThrow(/requester account/);
    await expect(approver.prepareTask(purchase, view, "place_order", evidence(1))).rejects.toThrow(/cannot run in state draft/);
  });

  it("wrong-wallet negative test: the validator rejects the step and the state does not move", async () => {
    const net = chain();
    const created = await net.connect(KEYS[0]).prepareCreate(purchase, KEYS.slice(0, 3));
    await net.connect(KEYS[0]).signAndSubmit(created);
    const runner = net.connect(KEYS[0]);
    await runner.signAndSubmit(await runner.prepareTask(purchase, (await runner.read(purchase, created.pointer))!, "submit_request", evidence(1)));
    const view = (await runner.read(purchase, created.pointer))!;
    // The requester tries the approver's task with its own key.
    const result = await runner.attemptWrongWallet(purchase, view, "approve_request");
    expect(result).toMatchObject({ requiredRole: "approver", roleKey: KEYS[1], connectedKey: KEYS[0], outcome: "Rejected by validator (phase 2)" });
    expect(result.evaluator).toMatch(/^rejected/);
    expect((await runner.read(purchase, created.pointer))!.datum).toMatchObject({ state: "submitted", step: 1 });
    await expect(net.connect(KEYS[1]).attemptWrongWallet(purchase, view, "approve_request")).rejects.toThrow(/IS the approver/);
  });

  it("starts the four-role choreography model on the same validator code", async () => {
    const model = choreography as ModelEntry;
    const net = chain();
    const created = await net.connect(KEYS[0]).prepareCreate(model, KEYS);
    await net.connect(KEYS[0]).signAndSubmit(created);
    const view = await net.connect(KEYS[0]).read(model, created.pointer);
    expect(view?.datum).toMatchObject({ state: "draft", step: 0, modelHash: model.modelHash, participants: KEYS });
    expect(created.pointer.policyId).not.toBe((await chain().connect(KEYS[0]).prepareCreate(purchase, KEYS.slice(0, 3))).pointer.policyId);
  });

  it.runIf(LIVE)("the Preview node's evaluator (Koios /ogmios) accepts every transaction of the path", async () => {
    const { fees } = await runPath(true);
    console.log("Preview-evaluated fees (lovelace):", fees, "total", fees.reduce((a, b) => a + b, 0));
  }, 120_000);
});
