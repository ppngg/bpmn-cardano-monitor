import { DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST } from "@meshsdk/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { YaciDevkitClient, yaciCostModels, yaciOutputToKoios, yaciOutputToMesh, yaciParamsToProtocol } from "./yaci";

const POLICY = "ab".repeat(28);
const output = {
  output_index: 1,
  address: "addr_test1wqexample",
  amount: [{ unit: "lovelace", quantity: "3000000" }, { unit: `${POLICY}50524f43455353`, quantity: "1" }],
  inline_datum: "d87980",
};

describe("Yaci Store mapping", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("maps outputs to Mesh UTxOs and to the Koios rows the history rebuild reads", () => {
    expect(yaciOutputToMesh(output, "ff".repeat(32))).toEqual({
      input: { txHash: "ff".repeat(32), outputIndex: 1 },
      output: { address: output.address, amount: output.amount, dataHash: undefined, plutusData: "d87980", scriptHash: undefined },
    });
    expect(yaciOutputToKoios(output, "ff".repeat(32))).toMatchObject({
      tx_index: 1, value: "3000000", payment_addr: { bech32: output.address }, inline_datum: { bytes: "d87980" },
      asset_list: [{ policy_id: POLICY, asset_name: "50524f43455353", quantity: "1" }],
    });
  });

  it("reads protocol parameters and cost models in Mesh's order", () => {
    const params = {
      min_fee_a: 44, min_fee_b: 155381, max_block_size: 90112, max_tx_size: 16384, max_block_header_size: 1100,
      key_deposit: "2000000", pool_deposit: "500000000", min_pool_cost: "170000000", price_mem: 0.0577, price_step: 0.0000721,
      max_tx_ex_mem: "16500000", max_tx_ex_steps: "10000000000", max_block_ex_mem: "72000000", max_block_ex_steps: "20000000000",
      max_val_size: "5000", collateral_percent: 150, max_collateral_inputs: 3, coins_per_utxo_size: "4310", min_fee_ref_script_cost_per_byte: 15,
      cost_models_raw: { PlutusV3: [3], PlutusV1: [1], PlutusV2: [2] },
    };
    const protocol = yaciParamsToProtocol(params);
    expect(protocol.minFeeA).toBe(44);
    expect(protocol.coinsPerUtxoSize).toBe(4310);
    expect(yaciCostModels(params)).toEqual([[1], [2], [3]]);
    expect(() => yaciCostModels({ ...params, cost_models_raw: {} })).toThrow(/cost models/);
    // DevKit with cardano-node 11 lists PlutusV3 only; V1/V2 fall back to Mesh's defaults.
    expect(yaciCostModels({ ...params, cost_models_raw: { PlutusV3: [3] } })).toEqual([DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, [3]]);
  });

  it("accepts both evaluator result shapes and sends the hex string", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { EvaluationResult: { "spend:0": { memory: 10, steps: 20 } } } })))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ validator: { purpose: "mint", index: 0 }, budget: { memory: 1, cpu: 2 } }])))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { EvaluationFailure: { ScriptFailures: {} } } })));
    vi.stubGlobal("fetch", fetchMock);
    const client = new YaciDevkitClient("http://yaci/api/v1", "http://admin");
    expect(await client.evaluateTx("84a0")).toEqual([{ tag: "SPEND", index: 0, budget: { mem: 10, steps: 20 } }]);
    expect(fetchMock.mock.calls[0][1].body).toBe("84a0");
    expect(await client.evaluateTx("84a0")).toEqual([{ tag: "MINT", index: 0, budget: { mem: 1, steps: 2 } }]);
    await expect(client.evaluateTx("84a0")).rejects.toThrow(/validator rejected/);
  });

  it("treats an unknown address or transaction as empty rather than failing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const client = new YaciDevkitClient("http://yaci/api/v1", "http://admin");
    expect(await client.fetchAddressUTxOs("addr_test1x")).toEqual([]);
    expect(await client.fetchTxInfo(["aa".repeat(32)])).toEqual([]);
  });
});
