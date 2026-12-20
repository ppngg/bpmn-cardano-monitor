import type { ExecuteTaskCommand, ExecutionRecord, ProcessInstance, RoleAssignments } from "../domain/types";
import type { EvidenceStore } from "../evidence/store";

export interface EvidenceCommitment {
  /** Manifest hash committed for this step, or null when the step carries no evidence. */
  hash: string | null;
  /** Human-readable origin of the value, shown next to the verification result. */
  source: string;
}

export interface ProcessGateway {
  readonly evidenceStore: EvidenceStore;
  createProcess(role: "applicant", roles?: RoleAssignments): Promise<ProcessInstance>;
  executeTask(command: ExecuteTaskCommand): Promise<ExecutionRecord>;
  getInstance(): Promise<ProcessInstance | null>;
  getHistory(): Promise<ExecutionRecord[]>;
  /** The evidence hash the ledger (or simulator) holds for this history record. */
  getEvidenceCommitment(record: ExecutionRecord): Promise<EvidenceCommitment>;
  reset(): Promise<void>;
}
