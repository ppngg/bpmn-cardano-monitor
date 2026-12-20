/**
 * Offline dry run of the two Preview transactions (process creation + evidence-bearing
 * "Submit document"). The wallet and Koios are mocked; Koios's Ogmios evaluator is replaced by
 * Mesh's local Scalus evaluator so the real Aiken validator runs against the real transactions.
 * This proves the build/evaluate path end to end without keys or network access. It does not
 * prove the Preview ledger accepts the transactions: only a live submission does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  pubKeyAddress,
  type IFetcher,
  type UTxO,
} from "@meshsdk/common";
import {
  OfflineEvaluatorScalus,
  deserializeTx,
  fromTxUnspentOutput,
  resolveTxHash,
  serializeAddressObj,
  TransactionId,
  TransactionInput,
  TransactionUnspentOutput,
} from "@meshsdk/core-cst";
import { CardanoGateway } from "./cardano";
import { MemoryEvidenceStore } from "../evidence/store";
import { decodeProcessDatum } from "../cardano/contract";
import type { ConnectedWallet } from "../cardano/wallet";

const KEY_HASH = "11".repeat(28);
const ADDRESS = serializeAddressObj(pubKeyAddress(KEY_HASH), 0);

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function outputsOf(txHex: string): UTxO[] {
  const tx = deserializeTx(txHex);
  return tx.body().outputs().map((output, index) =>
    fromTxUnspentOutput(new TransactionUnspentOutput(new TransactionInput(TransactionId(tx.getId()), BigInt(index)), output)));
}

function spentKeys(txHex: string): Set<string> {
  return new Set(deserializeTx(txHex).body().inputs().values().map((input) => `${input.transactionId()}#${input.index()}`));
}

const toKoios = (utxo: UTxO) => ({
  tx_hash: utxo.input.txHash, tx_index: utxo.input.outputIndex, payment_addr: { bech32: utxo.output.address },
  value: utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
  asset_list: utxo.output.amount.filter((a) => a.unit !== "lovelace").map((a) => ({ policy_id: a.unit.slice(0, 56), asset_name: a.unit.slice(56), quantity: a.quantity })),
  inline_datum: utxo.output.plutusData ? { bytes: utxo.output.plutusData } : null,
});

describe("Preview transaction dry run", () => {
  let ledger: UTxO[];
  let chainTxs: Array<{ hash: string; inputs: UTxO[]; outputs: UTxO[]; height: number }>;
  const calls: string[] = [];

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    chainTxs = [];
    ledger = [
      { input: { txHash: "aa".repeat(32), outputIndex: 0 }, output: { address: ADDRESS, amount: [{ unit: "lovelace", quantity: "100000000" }] } },
      { input: { txHash: "bb".repeat(32), outputIndex: 0 }, output: { address: ADDRESS, amount: [{ unit: "lovelace", quantity: "5000000" }] } },
    ];
    const find = (hash: string) => ledger.filter((utxo) => utxo.input.txHash === hash);
    const scalus = new OfflineEvaluatorScalus({ fetchUTxOs: async (hash: string) => find(hash) } as unknown as IFetcher, "preview");
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split("/api/v1/")[1];
      if (path.startsWith("asset_txs")) {
        const query = new URLSearchParams(path.split("?")[1]);
        const unit = `${query.get("_asset_policy")}${query.get("_asset_name")}`;
        calls.push("asset_txs");
        return json(chainTxs.filter((tx) => [...tx.inputs, ...tx.outputs].some((utxo) => utxo.output.amount.some((a) => a.unit === unit)))
          .map((tx) => ({ tx_hash: tx.hash, block_height: tx.height, block_time: 1_766_000_000 + tx.height })));
      }
      calls.push(path.split("?")[0]);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path === "tip") return json([{ epoch_no: 1200 }]);
      if (path.startsWith("epoch_params")) {
        const p = DEFAULT_PROTOCOL_PARAMETERS;
        return json([{
          epoch_no: 1200, min_fee_a: p.minFeeA, min_fee_b: p.minFeeB, max_block_size: p.maxBlockSize,
          max_tx_size: p.maxTxSize, max_bh_size: p.maxBlockHeaderSize, key_deposit: String(p.keyDeposit),
          pool_deposit: String(p.poolDeposit), decentralisation: null, min_pool_cost: p.minPoolCost,
          price_mem: p.priceMem, price_step: p.priceStep, max_tx_ex_mem: p.maxTxExMem, max_tx_ex_steps: p.maxTxExSteps,
          max_block_ex_mem: p.maxBlockExMem, max_block_ex_steps: p.maxBlockExSteps, max_val_size: p.maxValSize,
          collateral_percent: p.collateralPercent, max_collateral_inputs: p.maxCollateralInputs,
          coins_per_utxo_size: String(p.coinsPerUtxoSize), min_fee_ref_script_cost_per_byte: p.minFeeRefScriptCostPerByte,
          cost_models: { PlutusV1: DEFAULT_V1_COST_MODEL_LIST, PlutusV2: DEFAULT_V2_COST_MODEL_LIST, PlutusV3: DEFAULT_V3_COST_MODEL_LIST },
        }]);
      }
      if (path === "ogmios") {
        expect(body.params.additionalUtxo).toEqual([]);
        const actions = await scalus.evaluateTx(body.params.transaction.cbor);
        return json({ result: actions.map((action) => ({
          validator: { index: action.index, purpose: action.tag.toLowerCase() },
          budget: { memory: action.budget.mem, cpu: action.budget.steps },
        })) });
      }
      if (path === "address_info") {
        const address = body._addresses[0];
        return json([{ utxo_set: ledger.filter((utxo) => utxo.output.address === address).map((utxo) => ({
          tx_hash: utxo.input.txHash, tx_index: utxo.input.outputIndex,
          value: utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
          asset_list: utxo.output.amount.filter((a) => a.unit !== "lovelace").map((a) => ({ policy_id: a.unit.slice(0, 56), asset_name: a.unit.slice(56), quantity: a.quantity })),
          inline_datum: utxo.output.plutusData ? { bytes: utxo.output.plutusData } : null,
        })) }]);
      }
      if (path === "tx_info") {
        if (body._inputs === false && body._scripts === true) throw new TypeError("Failed to fetch"); // the builder must not need this output lookup
        // Like Koios: without _scripts, outputs carry no inline datum.
        // Like Koios: datum CBOR bytes only with both _scripts and _bytecode.
        const shape = (utxo: UTxO) => body._scripts === true && body._bytecode === true
          ? toKoios(utxo)
          : { ...toKoios(utxo), inline_datum: utxo.output.plutusData ? { value: {} } : null };
        return json(body._tx_hashes.flatMap((hash: string) => {
          const tx = chainTxs.find((item) => item.hash === hash);
          if (tx) return [{ tx_hash: hash, block_height: tx.height, block_time: 1_766_000_000 + tx.height, inputs: tx.inputs.map(shape), outputs: tx.outputs.map(shape) }];
          const outputs = find(hash);
          return outputs.length ? [{ tx_hash: hash, block_height: 1, outputs: outputs.map(shape) }] : [];
        }));
      }
      throw new Error(`unexpected Koios call ${path}`);
    }));
  });

  afterEach(() => vi.unstubAllGlobals());

  function mockWallet() {
    const submitted: string[] = [];
    let signatures = 0;
    const wallet = {
      getUtxos: async () => ledger.filter((utxo) => utxo.output.address === ADDRESS && utxo.input.txHash !== "bb".repeat(32)),
      getCollateral: async () => ledger.filter((utxo) => utxo.input.txHash === "bb".repeat(32)),
      signTx: async (tx: string) => { signatures += 1; return tx; },
      submitTx: async (tx: string) => {
        const spent = spentKeys(tx);
        chainTxs.push({ hash: resolveTxHash(tx), inputs: ledger.filter((utxo) => spent.has(`${utxo.input.txHash}#${utxo.input.outputIndex}`)), outputs: outputsOf(tx), height: chainTxs.length + 10 });
        ledger = [...ledger.filter((utxo) => !spent.has(`${utxo.input.txHash}#${utxo.input.outputIndex}`)), ...outputsOf(tx)];
        submitted.push(tx);
        return resolveTxHash(tx);
      },
    };
    return { wallet, submitted, signatures: () => signatures };
  }

  it("builds, evaluates and chains the creation and Submit-document transactions", async () => {
    const { wallet, submitted } = mockWallet();
    const connection = { wallet, walletId: "mock", address: ADDRESS, paymentKeyHash: KEY_HASH, networkId: 0 } as unknown as ConnectedWallet;
    const evidenceStore = new MemoryEvidenceStore();
    const gateway = new CardanoGateway(connection, undefined, evidenceStore);

    const instance = await gateway.createProcess("applicant");
    expect(instance.currentState).toBe("draft");
    // A process can be found again from its creation tx hash alone.
    const policyId = await gateway.getProcessId();
    await gateway.reset();
    await gateway.trackProcessOrCreationTx(resolveTxHash(submitted[0]));
    expect(await gateway.getProcessId()).toBe(policyId);
    expect(calls).toContain("epoch_params");

    const record = await gateway.executeTask({
      instanceId: instance.instanceId,
      taskId: "submit_document",
      role: "applicant",
      file: new File(["dry-run evidence"], "evidence.txt", { type: "text/plain" }),
    });
    expect(record.toState).toBe("submitted");
    expect(record.evidenceManifestHash).toMatch(/^[0-9a-f]{64}$/);
    // Evidence is stored off-chain before the transaction is signed.
    expect(evidenceStore.manifests.has(record.evidenceManifestHash!)).toBe(true);

    const stateOutput = outputsOf(submitted[1]).find((utxo) => utxo.output.plutusData)!;
    const datum = decodeProcessDatum(stateOutput.output.plutusData!);
    expect(datum).toMatchObject({ state: "submitted", step: 1, latestEvidenceHash: record.evidenceManifestHash });
    for (const tx of submitted) {
      const body = deserializeTx(tx).body();
      console.info(`dry-run tx ${resolveTxHash(tx)} fee=${body.fee()} size=${tx.length / 2}B`);
    }
  }, 120_000);

  it("dry run builds and evaluates without signing, uploading or submitting", async () => {
    const { wallet, submitted, signatures } = mockWallet();
    const connection = { wallet, walletId: "mock", address: ADDRESS, paymentKeyHash: KEY_HASH, networkId: 0 } as unknown as ConnectedWallet;
    const evidenceStore = new MemoryEvidenceStore();
    const gateway = new CardanoGateway(connection, undefined, evidenceStore);

    const create = await gateway.prepareCreateProcess();
    expect(create).toMatchObject({ kind: "create_process", toState: "draft", evidenceManifestHash: null });
    expect(create.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(BigInt(create.feeLovelace)).toBeGreaterThan(0n);
    expect(create.scripts).toEqual([expect.objectContaining({ purpose: "mint", index: 0 })]);
    expect(signatures()).toBe(0);
    expect(submitted).toHaveLength(0);
    expect(await gateway.getProcessId()).toBeNull();

    const instance = await gateway.signAndSubmit(create) as Awaited<ReturnType<typeof gateway.createProcess>>;
    expect(submitted).toHaveLength(1);
    expect(resolveTxHash(submitted[0])).toBe(create.txHash);
    await expect(gateway.signAndSubmit(create)).rejects.toThrow(/already submitted/);

    const task = await gateway.prepareTask({
      instanceId: instance.instanceId,
      taskId: "submit_document",
      role: "applicant",
      file: new File(["dry-run evidence"], "evidence.txt", { type: "text/plain" }),
    });
    expect(task).toMatchObject({ kind: "execute_task", fromState: "draft", toState: "submitted" });
    expect(task.scripts).toEqual([expect.objectContaining({ purpose: "spend" })]);
    expect(evidenceStore.manifests.size).toBe(0);
    expect(signatures()).toBe(1);

    gateway.discard(task);
    await expect(gateway.signAndSubmit(task)).rejects.toThrow(/build it again/);
    expect(submitted).toHaveLength(1);
    expect(evidenceStore.manifests.size).toBe(0);
  }, 120_000);
});
