// The BPMN reader and compiler work for any model in the supported subset, not just the one
// process that has a validator. For that one, the compiled table must equal both the app's
// table (src/domain/transitions.json) and the validator's (onchain/lib/process/transition.ak).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileModel, MODELS_DIR, parseBpmn } from "./bpmn-model.mjs";
import definition from "../src/domain/transitions.json" with { type: "json" };
import first from "../src/domain/transitions-v1.json" with { type: "json" };

const read = (file) => readFile(join(MODELS_DIR, file), "utf8");
const snake = (name) => name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();

/** The transition table as the Aiken validator states it. */
async function aikenTable() {
  const source = await readFile(join(MODELS_DIR, "..", "onchain", "lib", "process", "transition.ak"), "utf8");
  const fn = (name) => source.match(new RegExp(`pub fn ${name}\\b[\\s\\S]*?\\n}`))[0];
  const next = [...fn("next_state").matchAll(/\((\w+), (\w+)\) -> Some\((\w+)\)/g)].map(([, from, task, to]) => ({ from: snake(from), taskId: snake(task), to: snake(to) }));
  const signers = Object.fromEntries([...fn("required_signers").matchAll(/(\w+) -> \[([^\]]+)\]/g)].map(([, task, list]) => [snake(task), list.split(",").map((item) => item.trim().replace("datum.", ""))]));
  const evidence = new Set([...fn("requires_evidence").matchAll(/(\w+) -> True/g)].map(([, task]) => snake(task)));
  return next.map((t) => ({ ...t, signers: signers[t.taskId], evidenceRequired: evidence.has(t.taskId) }));
}

const key = (t) => `${t.taskId}:${t.from}>${t.to}:${t.signers}:${t.evidenceRequired}`;

describe("BPMN compiler", () => {
  it("compiles the deployed model to exactly the app's and the validator's tables", async () => {
    const compiled = compileModel(parseBpmn(await read("document-approval-choreography-v2.bpmn")));
    expect(compiled.problems).toEqual([]);
    expect(compiled).toMatchObject({ modelId: "document-approval-choreography-v2", initialState: "draft", terminalStates: ["archived", "rejected", "withdrawn"],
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

  it("still compiles both models of the first contract version to its table", async () => {
    for (const modelId of ["document-approval-v1", "document-approval-choreography-v1"]) {
      const compiled = compileModel(parseBpmn(await read(`${modelId}.bpmn`)));
      expect(compiled.problems).toEqual([]);
      expect(compiled).toMatchObject({ modelId, terminalStates: ["archived"], roles: ["applicant", "reviewer", "manager", "archivist"] });
      expect(compiled.transitions).toEqual(first.transitions);
    }
  });

  it("takes the signing role of a choreography task from its initiating participant", async () => {
    const model = parseBpmn(await read("document-approval-choreography-v1.bpmn"));
    expect(model.kind).toBe("choreography");
    const approve = model.tasks.find((t) => t.taskId === "approve_document");
    expect(approve).toMatchObject({ role: "manager", initiator: "Participant_manager",
      participantRefs: ["Participant_manager", "Participant_archivist"], messageFlowRefs: ["MessageFlow_approve"] });
  });

  it("reads the second signature of a task from pl:coSigners and checks it", async () => {
    const original = await read("document-approval-choreography-v2.bpmn");
    expect(parseBpmn(original).tasks.filter((t) => t.coSigners?.length).map((t) => [t.taskId, t.role, t.coSigners]).sort()).toEqual([
      ["approve_document", "reviewer", ["manager"]], ["archive_document", "archivist", ["manager"]], ["reject_document", "reviewer", ["manager"]]]);
    expect(original).toContain('pl:coSigners="manager"');
    expect(compileModel(parseBpmn(original.replace('pl:coSigners="manager"', 'pl:coSigners="auditor"'))).problems.join("\n")).toMatch(/auditor/);
  });

  it("reports choreography tasks that break the choreography rules", async () => {
    const original = await read("document-approval-choreography-v1.bpmn");
    const broken = original
      // The manager no longer takes part in Start review, so it cannot know when to approve.
      .replace(/(<bpmn:participantRef>Participant_reviewer<\/bpmn:participantRef>\s*)<bpmn:participantRef>Participant_manager<\/bpmn:participantRef>(\s*<bpmn:messageFlowRef>MessageFlow_start_review)/,
        "$1<bpmn:participantRef>Participant_applicant</bpmn:participantRef>$2")
      .replace('targetRef="Participant_manager" messageRef="Message_review_notice"', 'targetRef="Participant_applicant" messageRef="Message_review_notice"')
      // Archive document is initiated by somebody who does not take part in it.
      .replace('initiatingParticipantRef="Participant_archivist"', 'initiatingParticipantRef="Participant_reviewer"')
      // Request revision loses its initiating message.
      .replace("<bpmn:messageFlowRef>MessageFlow_request_revision</bpmn:messageFlowRef>", "");
    const problems = compileModel(parseBpmn(broken)).problems.join("\n");
    expect(problems).toMatch(/Task_approve_document: initiator Participant_manager does not take part in the preceding task Task_start_review/);
    expect(problems).toMatch(/Task_archive_document: the initiator Participant_reviewer is not one of its participants/);
    expect(problems).toMatch(/Task_request_revision has no initiating message from Participant_reviewer/);
    // The changed initiator also changes the signing role, so the table no longer matches the validator.
    expect(compileModel(parseBpmn(broken)).transitions.find((t) => t.taskId === "archive_document").role).toBe("reviewer");
  });

  it("reports process-only elements inside a choreography", async () => {
    const xml = (await read("document-approval-choreography-v1.bpmn"))
      .replace('<bpmn:endEvent id="End_archived"', '<bpmn:userTask id="Task_x" /><bpmn:parallelGateway id="Gateway_x" /><bpmn:endEvent id="End_archived"');
    const problems = compileModel(parseBpmn(xml)).problems.join("\n");
    expect(problems).toMatch(/userTask is outside the supported subset/);
    expect(problems).toMatch(/parallelGateway is outside the supported subset/);
  });

  it("refuses a file that is not BPMN", () => expect(() => parseBpmn("<definitions />")).toThrow(/Not a BPMN 2.0 file/));
});
