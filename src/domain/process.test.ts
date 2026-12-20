import { describe, expect, it } from "vitest";
import { enabledTransitions, getTransition } from "./process";

describe("document approval process", () => {
  it("enables only submission from draft", () => expect(enabledTransitions("draft").map((t) => t.taskId)).toEqual(["submit_document"]));
  it("supports both review decisions", () => expect(enabledTransitions("under_review").map((t) => t.taskId).sort()).toEqual(["approve_document", "request_revision"]));
  it("rejects a transition that is not enabled", () => expect(() => getTransition("draft", "approve_document")).toThrow(/not enabled/));
});
