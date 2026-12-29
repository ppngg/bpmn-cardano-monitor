import { describe, expect, it } from "vitest";
import type { UTxO } from "@meshsdk/common";
import { buildExecuteRedeemer, buildProcessDatum, decodeProcessDatum, outputReferenceData, selectStateUtxo } from "./contract";

const datum = {
  instanceId: "11".repeat(32),
  modelHash: "22".repeat(32),
  state: "draft" as const,
  step: 0,
  roles: { applicant: "01".repeat(28), reviewer: "02".repeat(28), manager: "03".repeat(28), archivist: "04".repeat(28) },
  latestEvidenceHash: "",
  depositor: "05".repeat(28),
  contractVersion: 2 as const,
};

function utxo(unit: string, quantity = "1", plutusData: string | undefined = "d87980"): UTxO {
  return { input: { txHash: "aa".repeat(32), outputIndex: 0 }, output: { address: "addr_test1", amount: [{ unit, quantity }], ...(plutusData === undefined ? {} : { plutusData }) } };
}

describe("Cardano data encoding", () => {
  it("encodes an output reference using the Aiken constructor shape", () => expect(outputReferenceData("aa".repeat(32), 3)).toEqual({ alternative: 0, fields: ["aa".repeat(32), 3] }));
  it("encodes the complete process datum in field order", () => expect((buildProcessDatum(datum) as { fields: unknown[] }).fields).toHaveLength(10));
  it("encodes Execute with nested task constructor", () => expect(buildExecuteRedeemer("approve_document", "33".repeat(32))).toEqual({ alternative: 0, fields: [{ alternative: 4, fields: [] }, "33".repeat(32)] }));
});

describe("process datum decoding", () => {
  // Constr 0 [instance, model, Submitted (Constr 1 []), 1, 4 role hashes, evidence], as on-chain CBOR.
  const cbor = "d8799f5820" + "11".repeat(32) + "5820" + "22".repeat(32) + "d87a8001"
    + ["01", "02", "03", "04"].map((role) => "581c" + role.repeat(28)).join("") + "5820" + "33".repeat(32) + "ff";
  it("decodes the inline datum CBOR read from Koios", () => expect(decodeProcessDatum(cbor)).toEqual({
    ...datum, state: "submitted", step: 1, latestEvidenceHash: "33".repeat(32), depositor: null, contractVersion: 1,
  }));
  it("decodes the current datum, which also names the depositor", () => expect(decodeProcessDatum(cbor.replace(/ff$/, `581c${"05".repeat(28)}ff`))).toEqual({
    ...datum, state: "submitted", step: 1, latestEvidenceHash: "33".repeat(32),
  }));
  it("decodes an empty evidence commitment", () => {
    const draft = cbor.replace("d87a8001", "d8798000").replace("5820" + "33".repeat(32) + "ff", "40ff");
    expect(decodeProcessDatum(draft)).toMatchObject({ state: "draft", step: 0, latestEvidenceHash: "" });
  });
  it("rejects a datum with the wrong shape", () => expect(() => decodeProcessDatum("d87980")).toThrow(/unexpected/));
});

describe("state UTxO selection", () => {
  it("selects the unique authenticated state", () => expect(selectStateUtxo([utxo("unit")], "unit").input.outputIndex).toBe(0));
  it("rejects missing state", () => expect(() => selectStateUtxo([], "unit")).toThrow(/No UTxO holds the process token/));
  it("rejects duplicated state", () => expect(() => selectStateUtxo([utxo("unit"), utxo("unit")], "unit")).toThrow(/found 2/));
  it("rejects a state without inline datum", () => {
    const state = utxo("unit");
    delete state.output.plutusData;
    expect(() => selectStateUtxo([state], "unit")).toThrow(/inline datum/);
  });
});
