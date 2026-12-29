import type { ProcessState, TaskId, TransitionDefinition } from "./types";
import definition from "./transitions.json";
import previous from "./transitions-v1.json";

/**
 * The implemented state machine. Single source for the app, the evidence server and the BPMN
 * consistency check (evidence-server/bpmn-model.mjs); it must match the Aiken validator.
 */
export const PROCESS_MODEL_ID = definition.modelId;
/**
 * SHA-256 of the exact bytes of the deployed model file (`definition.modelFile`). Committed in the datum of every
 * new process. A test fails if the file and this constant disagree.
 */
export const PROCESS_MODEL_HASH = "f1a63c1e2549255a0fabbad4236861a1f5743013343ab5d2447b40b3eaf581fa";
/** Placeholder model hash carried by processes created before the BPMN file existed (e.g. the 2026-12-17 Preview and DevKit runs). */
export const PLACEHOLDER_MODEL_HASH = "f7a3b98c3dc899742e8da258b368f830e7f6bcaadf98de92760a1635e9a0708b";

export const transitions = definition.transitions as TransitionDefinition[];
export const endStates = definition.terminalStates as ProcessState[];

/**
 * Version 1 is the first contract: one signer per task, no reject or withdraw, no closing. Its
 * processes stay on the chain, so the monitor can still read them, but not act on them.
 */
export type ContractVersion = 1 | 2;
export const transitionsOf = (version: ContractVersion): TransitionDefinition[] =>
  version === 1 ? previous.transitions as TransitionDefinition[] : transitions;

export const isEndState = (state: ProcessState) => endStates.includes(state);

/**
 * Cancelling ends a stuck process before its end state. It is not a task of the BPMN model: the
 * depositor starts it, the manager must agree, the token is burned and the deposit returned.
 */
export const CANCEL = { taskId: "cancel_process", label: "Cancel process", signers: ["depositor", "manager"] } as const;

export const stateLabels: Record<ProcessState, string> = {
  draft: "Draft",
  submitted: "Submitted",
  under_review: "Under review",
  revision_requested: "Revision requested",
  approved: "Approved",
  archived: "Archived",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
};

export function enabledTransitions(state: ProcessState): TransitionDefinition[] {
  return transitions.filter((transition) => transition.from === state);
}

export function getTransition(state: ProcessState, taskId: TaskId): TransitionDefinition {
  const transition = transitions.find((candidate) => candidate.from === state && candidate.taskId === taskId);
  if (!transition) throw new Error(`Task ${taskId} is not enabled in state ${state}.`);
  return transition;
}
