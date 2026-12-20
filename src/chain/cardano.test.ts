import { describe, expect, it } from "vitest";
import { parseRoleKey } from "./cardano";

describe("role key input", () => {
  it("accepts a 56-hex key hash", () => expect(parseRoleKey(` ${"AB".repeat(28)} `)).toBe("ab".repeat(28)));
  it("rejects a Mainnet address", () => expect(() => parseRoleKey("addr1qxyz")).toThrow(/Mainnet/));
  it("rejects anything else", () => expect(() => parseRoleKey("hello")).toThrow(/neither/));
});
