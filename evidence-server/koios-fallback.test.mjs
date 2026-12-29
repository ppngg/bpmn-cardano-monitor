import { describe, expect, it } from "vitest";
import { addMissingTxInfo } from "./koios-fallback.mjs";

describe("Koios tx_info rows from other endpoints", () => {
  it("asks only for the transactions tx_info left out and rebuilds datum, block and fee", async () => {
    const asked = [];
    const request = async (path, body) => {
      asked.push([path, body._tx_hashes ?? body._utxo_refs]);
      return path === "tx_utxos"
        ? [{ tx_hash: "bb", inputs: [{ tx_hash: "aa", tx_index: 1, value: "9000000" }], outputs: [{ tx_hash: "bb", tx_index: 1, value: "5700000" }, { tx_hash: "bb", tx_index: 0, value: "3000000" }] }]
        : [{ tx_hash: "bb", tx_index: 0, block_height: 7, block_time: 1000, inline_datum: { bytes: "d87980" } }, { tx_hash: "bb", tx_index: 1, block_height: 7, block_time: 1000, inline_datum: null }];
    };
    const [known, rebuilt, ...rest] = await addMissingTxInfo(request, ["aa", "bb", "cc"], [{ tx_hash: "aa" }]);
    expect(asked).toEqual([["tx_utxos", ["bb", "cc"]], ["utxo_info", ["bb#1", "bb#0"]]]);
    expect(known).toEqual({ tx_hash: "aa" });
    expect(rebuilt).toMatchObject({ tx_hash: "bb", block_height: 7, tx_timestamp: 1000, fee: "300000" });
    expect(rebuilt.outputs.map((output) => output.inline_datum)).toEqual([null, { bytes: "d87980" }]);
    expect(rest).toEqual([]);
  });

  it("asks nothing when tx_info is complete", async () => {
    const rows = [{ tx_hash: "aa" }];
    expect(await addMissingTxInfo(() => { throw new Error("not needed"); }, ["aa"], rows)).toBe(rows);
  });
});
