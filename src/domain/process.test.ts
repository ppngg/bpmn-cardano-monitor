import { describe, expect, it } from "vitest";
import { endStates, enabledTransitions, getTransition, isEndState, transitions } from "./process";

describe("document approval process", () => {
  it("enables only submission from draft", () => expect(enabledTransitions("draft").map((t) => t.taskId)).toEqual(["submit_document"]));
  it("supports the three review decisions", () => expect(enabledTransitions("under_review").map((t) => t.taskId).sort()).toEqual(["approve_document", "reject_document", "request_revision"]));
  it("rejects a transition that is not enabled", () => expect(() => getTransition("draft", "approve_document")).toThrow(/not enabled/));
  it("needs two different roles to approve, reject and archive", () => {
    expect(transitions.filter((t) => t.signers.length > 1).map((t) => [t.taskId, t.signers])).toEqual([
      ["approve_document", ["reviewer", "manager"]], ["archive_document", ["archivist", "manager"]], ["reject_document", ["reviewer", "manager"]]]);
    expect(transitions.every((t) => t.signers[0] === t.role && new Set(t.signers).size === t.signers.length)).toBe(true);
  });
  it("ends exactly where no task is left", () => {
    expect(endStates).toEqual(["archived", "rejected", "withdrawn"]);
    for (const state of new Set(transitions.flatMap((t) => [t.from, t.to]))) expect(isEndState(state)).toBe(enabledTransitions(state).length === 0);
  });
});
