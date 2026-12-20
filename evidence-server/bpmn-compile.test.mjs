// The BPMN reader and compiler work for any model in the supported subset, not just the one
// process that has a validator. For that one, the compiled table must equal both the app's
// table (src/domain/transitions.json) and the validator's (onchain/lib/process/transition.ak).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileModel, MODELS_DIR, parseBpmn } from "./bpmn-model.mjs";
import definition from "../src/domain/transitions.json" with { type: "json" };

const read = (file) => readFile(join(MODELS_DIR, file), "utf8");
const snake = (name) => name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();

/** The transition table as the Aiken validator states it. */
async function aikenTable() {
  const source = await readFile(join(MODELS_DIR, "..", "onchain", "lib", "process", "transition.ak"), "utf8");
  const fn = (name) => source.match(new RegExp(`pub fn ${name}\\b[\\s\\S]*?\\n}`))[0];
  const next = [...fn("next_state").matchAll(/\((\w+), (\w+)\) -> Some\((\w+)\)/g)].map(([, from, task, to]) => ({ from: snake(from), taskId: snake(task), to: snake(to) }));
  const signer = Object.fromEntries([...fn("required_signer").matchAll(/(\w+) -> (\w+)/g)].map(([, task, role]) => [snake(task), role]));
  const evidence = new Set([...fn("requires_evidence").matchAll(/(\w+) -> True/g)].map(([, task]) => snake(task)));
  return next.map((t) => ({ ...t, role: signer[t.taskId], evidenceRequired: evidence.has(t.taskId) }));
}

const key = (t) => `${t.taskId}:${t.from}>${t.to}:${t.role}:${t.evidenceRequired}`;

describe("BPMN compiler", () => {
  it("compiles the deployed model to exactly the app's and the validator's tables", async () => {
    const compiled = compileModel(parseBpmn(await read("document-approval-v1.bpmn")));
    expect(compiled.problems).toEqual([]);
    expect(compiled).toMatchObject({ modelId: "document-approval-v1", initialState: "draft", terminalStates: ["archived"],
      roles: ["applicant", "reviewer", "manager", "archivist"] });
    expect(compiled.transitions).toEqual(definition.transitions);
    expect(compiled.transitions.map(key).sort()).toEqual((await aikenTable()).map(key).sort());
  });

  it("compiles a different model in the subset", async () => {
    const compiled = compileModel(parseBpmn(await read("examples/purchase-request-v1.bpmn")));
    expect(compiled.problems).toEqual([]);
    expect(compiled).toMatchObject({ modelId: "purchase-request-v1", initialState: "draft", terminalStates: ["rejected", "closed"],
      roles: ["requester", "approver", "buyer"], states: ["draft", "submitted", "approved", "rejected", "ordered", "closed"] });
    expect(compiled.transitions.map((t) => `${t.from} -${t.taskId}/${t.role}-> ${t.to}`)).toEqual([
      "draft -submit_request/requester-> submitted", "submitted -approve_request/approver-> approved",
      "submitted -reject_request/approver-> rejected", "approved -place_order/buyer-> ordered",
      "ordered -confirm_delivery/requester-> closed"]);
  });

  it("does not depend on the prefixes or quoting a modeller chooses", async () => {
    const original = await read("document-approval-v1.bpmn");
    const reference = compileModel(parseBpmn(original));
    const defaultNamespace = original.replace(/xmlns:bpmn=/, "xmlns=").replace(/<(\/?)bpmn:/g, "<$1");
    const otherPrefixes = original.replace(/xmlns:bpmn=/, "xmlns:semantic=").replace(/<(\/?)bpmn:/g, "<$1semantic:")
      .replace(/xmlns:pl=/, "xmlns:ledger=").replace(/\bpl:/g, "ledger:").replace(/pl:taskId="(\w+)"/g, "ledger:taskId='$1'");
    for (const variant of [defaultNamespace, otherPrefixes]) {
      const compiled = compileModel(parseBpmn(variant));
      expect(compiled.problems).toEqual([]);
      expect(compiled.transitions).toEqual(reference.transitions);
    }
  });

  it("reports what makes a model unusable", async () => {
    const original = await read("examples/purchase-request-v1.bpmn");
    const broken = original
      .replace('pl:taskId="place_order"', 'pl:taskId="submit_request"')                   // duplicate task
      .replace('pl:evidenceRequired="false"', 'pl:evidenceRequired="maybe"')              // bad attribute
      .replace('<bpmn:flowNodeRef>Task_place_order</bpmn:flowNodeRef>', "")               // no lane, so no role
      .replace('pl:fromState="ordered" pl:toState="closed"', 'pl:fromState="ordered" pl:toState="lost"') // dead end
      .replace('<bpmn:sequenceFlow id="Flow_6" sourceRef="Task_approve_request" targetRef="Task_place_order" />', ""); // unreachable task
    const problems = compileModel(parseBpmn(broken)).problems.join("\n");
    expect(problems).toMatch(/pl:taskId submit_request is used twice/);
    expect(problems).toMatch(/pl:evidenceRequired must be "true" or "false"/);
    expect(problems).toMatch(/Task_place_order is not in a lane with a pl:role/);
    expect(problems).toMatch(/No end state can be reached from lost/);
    expect(problems).toMatch(/Task_place_order is not on any path from the start event/);
  });

  it("refuses a file that is not BPMN", () => expect(() => parseBpmn("<definitions />")).toThrow(/Not a BPMN 2.0 file/));
});
