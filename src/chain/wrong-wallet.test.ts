import { describe, expect, it } from "vitest";
import { failureReason } from "./cardano";

describe("wrong-wallet negative test: failure classification", () => {
  it("names a missing required-signer witness as a phase-1 ledger rejection", () => {
    expect(failureReason('{"contents":{"contents":{"contents":{"era":"ShelleyBasedEraConway","error":["ConwayUtxowFailure (MissingVKeyWitnessesUTXOW (fromList [KeyHash \\"ab\\"]))"]}}}}'))
      .toMatch(/phase 1/);
  });
  it("names a failed script as a phase-2 validator rejection", () => {
    expect(failureReason("ConwayUtxowFailure (UtxoFailure (UtxosFailure (ValidationTagMismatch (IsValid True) ...")).toMatch(/phase 2/);
    expect(failureReason('Koios evaluation failed: {"code":3010,"message":"Some scripts of the transactions terminated with error(s)."}')).toMatch(/script evaluation failed/);
  });
  it("keeps other errors short", () => {
    expect(failureReason("x".repeat(400)).length).toBeLessThan(170);
  });
});
