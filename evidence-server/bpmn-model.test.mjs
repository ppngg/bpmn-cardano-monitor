import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkModel, implementedTransitions, loadModels, MODELS_DIR, parseBpmn, PLACEHOLDER_MODEL_HASH } from "./bpmn-model.mjs";
import { PLACEHOLDER_MODEL_HASH as APP_PLACEHOLDER, PROCESS_MODEL_HASH, PROCESS_MODEL_ID, transitions, transitionsOf } from "../src/domain/process.ts";

describe("BPMN model", () => {
  it("PROCESS_MODEL_HASH is the SHA-256 of the exact model file bytes", async () => {
    const bytes = await readFile(join(MODELS_DIR, "document-approval-choreography-v2.bpmn"));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(PROCESS_MODEL_HASH);
    expect(APP_PLACEHOLDER).toBe(PLACEHOLDER_MODEL_HASH);
  });

  it("matches the implemented transitions, roles and evidence rules", async () => {
    const entry = (await loadModels()).find((e) => e.file === "models/document-approval-choreography-v2.bpmn");
    expect(entry.model.modelId).toBe(PROCESS_MODEL_ID);
    expect(entry.model.tasks).toHaveLength(8);
    expect(checkModel(entry.model, transitions)).toEqual([]);
  });

  it("still reads both models of the first contract version", async () => {
    const entries = (await loadModels()).filter((e) => /-v1\.bpmn$/.test(e.file) && !e.file.includes("examples"));
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(checkModel(entry.model, implementedTransitions(entry))).toEqual([]);
  });

  it("reports a model that drifts from the implementation", async () => {
    const xml = (await readFile(join(MODELS_DIR, "document-approval-v1.bpmn"), "utf8"))
      .replace('pl:taskId="approve_document" pl:evidenceRequired="true"', 'pl:taskId="approve_document" pl:evidenceRequired="false"')
      .replace('<bpmn:flowNodeRef>Task_archive_document</bpmn:flowNodeRef>', '')
      .replace('sourceRef="Task_request_revision" targetRef="Task_resubmit_document"', 'sourceRef="Task_request_revision" targetRef="Task_approve_document"');
    const problems = checkModel(parseBpmn(xml), transitionsOf(1));
    expect(problems.join("\n")).toMatch(/approve_document: BPMN evidenceRequired is false/);
    expect(problems.join("\n")).toMatch(/archive_document: BPMN role is undefined/);
    expect(problems.join("\n")).toMatch(/Flow_revision_resubmit: .* ends in revision_requested, but .* starts from under_review/);
  });

  it("reports BPMN elements outside the supported subset", async () => {
    const xml = (await readFile(join(MODELS_DIR, "document-approval-v1.bpmn"), "utf8"))
      .replace('<bpmn:exclusiveGateway id="Gateway_review_decision"', '<bpmn:parallelGateway id="Gateway_review_decision"')
      .replace('</bpmn:exclusiveGateway>', '</bpmn:parallelGateway>')
      .replace('<bpmn:endEvent id="End_archived"', '<bpmn:boundaryEvent id="Timer_1" attachedToRef="Task_start_review" /><bpmn:endEvent id="End_archived"');
    const problems = checkModel(parseBpmn(xml), transitionsOf(1)).join("\n");
    expect(problems).toMatch(/parallelGateway is outside the supported subset/);
    expect(problems).toMatch(/boundaryEvent is outside the supported subset/);
  });
});
