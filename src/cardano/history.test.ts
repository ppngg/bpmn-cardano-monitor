import { describe, expect, it } from "vitest";
import { toPlutusData } from "@meshsdk/core-cst";
import type { Data } from "@meshsdk/common";
import { buildProcessDatum, decodeProcessDatum, type ChainProcessDatum } from "./contract";
import { findCreationTx, rebuildHistory, recoverSeed } from "./history";
import type { KoiosTxInfo } from "./koios";

const POLICY = "ab".repeat(28);
const NAME = "50524f43455353";
const roles = { applicant: "01".repeat(28), reviewer: "02".repeat(28), manager: "03".repeat(28), archivist: "04".repeat(28) };
const base: ChainProcessDatum = { instanceId: "11".repeat(32), modelHash: "22".repeat(32), state: "draft", step: 0, roles, latestEvidenceHash: "", depositor: "05".repeat(28), contractVersion: 2 };

const cbor = (datum: ChainProcessDatum) => toPlutusData(buildProcessDatum(datum) as Data).toCbor();

function tx(hash: string, height: number, datum: ChainProcessDatum, inputs: KoiosTxInfo["inputs"] = []): KoiosTxInfo {
  return {
    tx_hash: hash.repeat(64).slice(0, 64),
    block_height: height,
    block_time: 1_766_000_000 + height,
    inputs,
    outputs: [
      { tx_hash: hash, tx_index: 0, value: "9000000", payment_addr: { bech32: "addr_test1wallet" } },
      { tx_hash: hash, tx_index: 1, value: "3000000", payment_addr: { bech32: "addr_test1script" },
        asset_list: [{ policy_id: POLICY, asset_name: NAME, quantity: "1" }], inline_datum: { bytes: cbor(datum) } },
    ],
  };
}

const trail = [
  tx("a", 100, base, [{ tx_hash: "ee".repeat(32), tx_index: 3, value: "50000000", payment_addr: { bech32: "addr_test1wallet" } }]),
  tx("b", 110, { ...base, state: "submitted", step: 1, latestEvidenceHash: "33".repeat(32) }),
  tx("c", 120, { ...base, state: "under_review", step: 2 }),
  tx("d", 130, { ...base, state: "revision_requested", step: 3, latestEvidenceHash: "44".repeat(32) }),
];

describe("process datum decoding", () => {
  it("round-trips the on-chain CBOR of a process datum", () => {
    const datum = { ...base, state: "approved" as const, step: 7, latestEvidenceHash: "55".repeat(32) };
    expect(decodeProcessDatum(cbor(datum))).toEqual(datum);
  });
});

describe("rebuilding history from the thread token's transactions", () => {
  it("orders steps by datum and infers each task from consecutive states", () => {
    const shuffled = [trail[2], trail[0], trail[3], trail[1]];
    const result = rebuildHistory(shuffled, POLICY, NAME);
    expect(result.warnings).toEqual([]);
    expect(result.records.map((r) => r.taskId)).toEqual(["create_process", "submit_document", "start_review", "request_revision"]);
    expect(result.records[3]).toMatchObject({ role: "reviewer", actorKeyHash: roles.reviewer, evidenceManifestHash: "44".repeat(32), blockHeight: 130 });
    expect(result.instance).toMatchObject({ currentState: "revision_requested", step: 3, latestTxHash: trail[3].tx_hash });
  });

  it("attaches locally stored evidence manifests by hash", () => {
    const manifest = { fileName: "doc.pdf" } as never;
    const result = rebuildHistory(trail, POLICY, NAME, (hash) => (hash === "33".repeat(32) ? manifest : null));
    expect(result.records[1].evidenceManifest).toBe(manifest);
    expect(result.records[3].evidenceManifest).toBeNull();
  });

  it("ignores unconfirmed transactions and reports gaps and illegal moves", () => {
    const pending = { ...trail[2], block_height: null };
    const jump = tx("f", 140, { ...base, state: "archived", step: 5 });
    const result = rebuildHistory([trail[0], trail[1], pending, jump], POLICY, NAME);
    expect(result.records).toHaveLength(3);
    expect(result.warnings.join(" ")).toMatch(/Steps 2–4 are missing/);
    expect(result.warnings.join(" ")).toMatch(/not in the process model/);
  });

  it("fails clearly when the token has no confirmed history", () => {
    expect(() => rebuildHistory([], POLICY, NAME)).toThrow(/No confirmed transaction/);
  });

  it("finds the creation transaction and recovers the seed that parameterises the script", () => {
    const creation = findCreationTx(trail, POLICY, NAME)!;
    expect(creation.tx_hash).toBe(trail[0].tx_hash);
    const seed = recoverSeed(creation, POLICY, (candidate) => (candidate.input.outputIndex === 3 ? POLICY : "00"));
    expect(seed.input).toEqual({ txHash: "ee".repeat(32), outputIndex: 3 });
    expect(() => recoverSeed(creation, POLICY, () => "00")).toThrow(/re-derives/);
  });

  it("adds the closing transaction, which burns the token, as the last record", () => {
    const end = tx("e", 140, { ...base, state: "withdrawn", step: 4 });
    const closing: KoiosTxInfo = { ...tx("9", 150, base, [{ ...end.outputs![1], tx_hash: end.tx_hash }]), outputs: [{ tx_hash: "9", tx_index: 0, value: "3000000", payment_addr: { bech32: "addr_test1wallet" } }] };
    const result = rebuildHistory([...trail, end, closing], POLICY, NAME);
    expect(result.warnings).toEqual([]);
    expect(result.records.at(-2)).toMatchObject({ taskId: "withdraw_document", signers: ["applicant"] });
    expect(result.records.at(-1)).toMatchObject({ taskId: "close_process", step: 5, role: "depositor", actorKeyHash: base.depositor });
    expect(result.instance).toMatchObject({ currentState: "withdrawn", step: 4, closedTxHash: closing.tx_hash });
    // A transaction that does not spend the last state is not taken for the closing.
    const other = rebuildHistory([...trail, end, { ...closing, inputs: [] }], POLICY, NAME);
    expect(other.instance.closedTxHash).toBeNull();
    expect(other.warnings.join(" ")).toMatch(/does not spend its last state/);
  });
});
