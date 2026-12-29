import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserKoiosClient, koiosUtxoToMesh, meshUtxoToOgmios, koiosFetch } from "./koios";
import type { KoiosBuilderFetcher } from "./koios-fetcher";
import { PreviewReader } from "./network";

afterEach(() => vi.unstubAllGlobals());

describe("Koios browser adapter", () => {
  it("maps a Koios output to the Mesh UTxO shape", () => {
    const mapped = koiosUtxoToMesh({
      tx_hash: "aa".repeat(32),
      tx_index: 2,
      value: "3000000",
      asset_list: [{ policy_id: "bb".repeat(28), asset_name: "50524f43455353", quantity: "1" }],
      datum_hash: "cc".repeat(32),
      inline_datum: { bytes: "d87980" },
    }, "addr_test1_script");

    expect(mapped.input).toEqual({ txHash: "aa".repeat(32), outputIndex: 2 });
    expect(mapped.output.amount).toEqual([
      { unit: "lovelace", quantity: "3000000" },
      { unit: `${"bb".repeat(28)}50524f43455353`, quantity: "1" },
    ]);
    expect(mapped.output.plutusData).toBe("d87980");
  });

  it("queries address_info and filters by authenticated asset", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([{ utxo_set: [{
      tx_hash: "aa".repeat(32), tx_index: 0, value: "3000000",
      asset_list: [{ policy_id: "bb".repeat(28), asset_name: "01", quantity: "1" }],
    }] }]), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new BrowserKoiosClient("https://koios.test");
    const result = await client.fetchAddressUTxOs("addr_test1_script", `${"bb".repeat(28)}01`);
    expect(result).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith("https://koios.test/address_info", expect.objectContaining({ method: "POST" }));
  });

  it("maps Ogmios evaluation budgets to Mesh actions", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: [{
      validator: { index: 0, purpose: "spend" }, budget: { memory: 123, cpu: 456 },
    }] }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const [action] = await new BrowserKoiosClient("https://koios.test").evaluateTx("84a0");
    expect(action).toEqual({ index: 0, tag: "SPEND", budget: { mem: 123, steps: 456 } });
  });
});

describe("Koios history queries", () => {
  it("lists asset transactions with history enabled", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([{ tx_hash: "aa", block_height: 1 }]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const rows = await new BrowserKoiosClient("https://koios.test").fetchAssetTxs("bb", "01");
    expect(rows).toHaveLength(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://koios.test/asset_txs?_asset_policy=bb&_asset_name=01&_history=true");
  });

  it("requests tx_info with inputs in batches", async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) =>
      new Response(JSON.stringify(JSON.parse(String(init.body))._tx_hashes.map((tx_hash: string) => ({ tx_hash }))), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await new BrowserKoiosClient("https://koios.test").fetchTxInfo(["a", "b", "c"], 2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ _tx_hashes: ["a", "b"], _inputs: true });
  });
  it("forwards additional UTxOs to Ogmios in the v6 additionalUtxo format", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: [] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const policy = "bb".repeat(28);
    const utxo = {
      input: { txHash: "aa".repeat(32), outputIndex: 1 },
      output: {
        address: "addr_test1_script",
        amount: [
          { unit: "lovelace", quantity: "3000000" },
          { unit: `${policy}50524f43455353`, quantity: "1" },
        ],
        plutusData: "d87980",
      },
    };
    await new BrowserKoiosClient("https://koios.test").evaluateTx("84a0", [utxo, utxo]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://koios.test/ogmios");
    const body = JSON.parse(String(init.body));
    expect(body.params.additionalUtxo).toEqual([{
      transaction: { id: "aa".repeat(32) },
      index: 1,
      address: "addr_test1_script",
      value: { ada: { lovelace: 3000000 }, [policy]: { "50524f43455353": 1 } },
      datum: "d87980",
    }]);
  });

  it("rejects chained transactions instead of silently dropping them", async () => {
    vi.stubGlobal("fetch", vi.fn());
    await expect(new BrowserKoiosClient("https://koios.test").evaluateTx("84a0", [], ["84a0"]))
      .rejects.toThrow(/chained/);
  });

  it("maps a datum-hash UTxO without an inline datum", () => {
    const mapped = meshUtxoToOgmios({
      input: { txHash: "aa".repeat(32), outputIndex: 0 },
      output: { address: "addr_test1", amount: [{ unit: "lovelace", quantity: "2000000" }], dataHash: "cc".repeat(32) },
    });
    expect(mapped.datumHash).toBe("cc".repeat(32));
    expect(mapped.datum).toBeUndefined();
  });


  it("retries rate limits and dropped connections, then gives a clear error", async () => {
    const ok = new Response("[]", { status: 200 });
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(ok);
    vi.stubGlobal("fetch", fetchMock);
    expect(await koiosFetch("https://koios.test/tip", {}, 4, 1)).toBe(ok);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(koiosFetch("https://koios.test/tip", {}, 3, 1)).rejects.toThrow(/koios.test could not be reached after 3 attempts \(Failed to fetch\)/);
  });

  it("does not retry ordinary client errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await koiosFetch("https://koios.test/tip", {}, 4, 1)).status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("runs the script locally when the evaluator cannot answer, but not when the script refused", async () => {
    const fetcher = { fetchCostModels: vi.fn().mockRejectedValue(new Error("local run started")) } as unknown as KoiosBuilderFetcher;
    const reader = new PreviewReader(fetcher, "https://koios.test");
    const answer = (code: number) => vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 3010, data: [{ error: { code } }] } }), { status: 400 })));
    for (const code of [3004, 3110]) { answer(code); await expect(reader.evaluateTx("84")).rejects.toThrow("local run started"); }
    answer(3012);
    await expect(reader.evaluateTx("84")).rejects.toThrow(/3012/);
  });
});
