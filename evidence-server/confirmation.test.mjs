import { afterEach, describe, expect, it } from "vitest";
import { confirmationDepth, depthOf } from "./confirmation.mjs";

describe("confirmation policy", () => {
  afterEach(() => { delete process.env.CONFIRMATION_DEPTH; });
  it("counts the transaction's own block", () => expect(depthOf("preview", 100, 100, 432).depth).toBe(1));
  it("is included below the confirmation depth and confirmed from it", () => {
    expect(depthOf("preview", 100, 108, 432).confirmation).toBe("included");
    expect(depthOf("preview", 100, 109, 432)).toEqual({ depth: 10, confirmation: "confirmed" });
    expect(depthOf("devkit", 100, 102, 100)).toEqual({ depth: 3, confirmation: "confirmed" });
  });
  it("is immutable once deeper than the security parameter k", () => {
    expect(depthOf("devkit", 100, 199, 100).confirmation).toBe("confirmed");
    expect(depthOf("devkit", 100, 200, 100)).toEqual({ depth: 101, confirmation: "immutable" });
  });
  it("is unknown without a tip", () => expect(depthOf("preview", 100, null, 432)).toEqual({ depth: null, confirmation: "unknown" }));
  it("takes CONFIRMATION_DEPTH from the environment", () => {
    process.env.CONFIRMATION_DEPTH = "30";
    expect(confirmationDepth("preview")).toBe(30);
  });
});
