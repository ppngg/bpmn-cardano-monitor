import type { ProcessState, TaskId, TransitionDefinition } from "./types";
import definition from "./transitions.json";

/**
 * The implemented state machine. Single source for the app, the evidence server and the BPMN
 * consistency check (evidence-server/bpmn-model.mjs); it must match the Aiken validator.
 */
export const PROCESS_MODEL_ID = definition.modelId;
/**
 * SHA-256 of the exact bytes of models/document-approval-v1.bpmn. Committed in the datum of every
 * new process. A test fails if the file and this constant disagree.
 */
export const PROCESS_MODEL_HASH = "7d302e1c5d554bad763ccb9a02408ff0e2afa094011212dadd1549ad3bda4164";
/** Placeholder model hash carried by processes created before the BPMN file existed (e.g. the 2026-12-17 Preview and DevKit runs). */
export const PLACEHOLDER_MODEL_HASH = "f7a3b98c3dc899742e8da258b368f830e7f6bcaadf98de92760a1635e9a0708b";

export const transitions = definition.transitions as TransitionDefinition[];

export const stateLabels: Record<ProcessState, string> = {
  draft: "Draft",
  submitted: "Submitted",
  under_review: "Under review",
  revision_requested: "Revision requested",
  approved: "Approved",
  archived: "Archived",
};

export function enabledTransitions(state: ProcessState): TransitionDefinition[] {
  return transitions.filter((transition) => transition.from === state);
}

export function getTransition(state: ProcessState, taskId: TaskId): TransitionDefinition {
  const transition = transitions.find((candidate) => candidate.from === state && candidate.taskId === taskId);
  if (!transition) throw new Error(`Task ${taskId} is not enabled in state ${state}.`);
  return transition;
}
