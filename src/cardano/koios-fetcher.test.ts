import { afterEach, describe, expect, it, vi } from "vitest";
import { KoiosBuilderFetcher, koiosCostModels, koiosParamsToProtocol, type KoiosEpochParams } from "./koios-fetcher";

afterEach(() => vi.unstubAllGlobals());

describe("Koios builder fetcher", () => {
  const epochParams: KoiosEpochParams = {
    epoch_no: 1200, min_fee_a: 44, min_fee_b: 155381, max_block_size: 90112, max_tx_size: 16384,
    max_bh_size: 1100, key_deposit: "2000000", pool_deposit: "500000000", decentralisation: null,
    min_pool_cost: "170000000", price_mem: 0.0577, price_step: 0.0000721, max_tx_ex_mem: "14000000",
    max_tx_ex_steps: "10000000000", max_block_ex_mem: "62000000", max_block_ex_steps: "20000000000",
    max_val_size: 5000, collateral_percent: 150, max_collateral_inputs: 3, coins_per_utxo_size: "4310",
    min_fee_ref_script_cost_per_byte: 15,
    cost_models: { PlutusV1: [1, 2], PlutusV2: [3, 4], PlutusV3: [5, 6, 7] },
  };

  it("maps Koios epoch_params to Mesh protocol parameters and cost models", () => {
    const protocol = koiosParamsToProtocol(epochParams);
    expect(protocol).toMatchObject({
      epoch: 1200, minFeeA: 44, minFeeB: 155381, keyDeposit: 2000000, coinsPerUtxoSize: 4310,
      maxTxExMem: "14000000", collateralPercent: 150, minFeeRefScriptCostPerByte: 15, decentralisation: 0,
    });
    expect(koiosCostModels(epochParams)).toEqual([[1, 2], [3, 4], [5, 6, 7]]);
    expect(() => koiosCostModels({ ...epochParams, cost_models: { PlutusV1: [1] } })).toThrow(/cost models/);
  });

  it("reads the current epoch from tip and caches the parameters", async () => {
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.endsWith("/tip") ? [{ epoch_no: 1200 }] : [epochParams],
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new KoiosBuilderFetcher("https://koios.test");
    expect((await client.fetchProtocolParameters(Number.NaN)).epoch).toBe(1200);
    expect(await client.fetchCostModels()).toHaveLength(3);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://koios.test/tip",
      "https://koios.test/epoch_params?_epoch_no=1200",
    ]);
  });

  it("answers remembered inputs without calling Koios", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const fetcher = new KoiosBuilderFetcher("https://koios.test");
    const utxo = { input: { txHash: "AA".repeat(32), outputIndex: 1 }, output: { address: "addr_test1", amount: [{ unit: "lovelace", quantity: "5000000" }] } };
    fetcher.remember([utxo]);
    expect(await fetcher.fetchUTxOs("aa".repeat(32))).toEqual([utxo]);
    expect(await fetcher.fetchUTxOs("aa".repeat(32), 1)).toEqual([utxo]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

