export type ProcessState =
  | "draft"
  | "submitted"
  | "under_review"
  | "revision_requested"
  | "approved"
  | "archived";

export type Role = "applicant" | "reviewer" | "manager" | "archivist";

export type TaskId =
  | "submit_document"
  | "start_review"
  | "request_revision"
  | "resubmit_document"
  | "approve_document"
  | "archive_document";

export interface TransitionDefinition {
  taskId: TaskId;
  label: string;
  from: ProcessState;
  to: ProcessState;
  role: Role;
  evidenceRequired: boolean;
}

export interface ProcessInstance {
  instanceId: string;
  modelId: string;
  modelHash: string;
  currentState: ProcessState;
  step: number;
  latestEvidenceHash: string | null;
  latestTxHash: string;
}

export interface EvidenceManifest {
  schemaVersion: 1;
  processInstanceId: string;
  stepNumber: number;
  taskId: TaskId;
  fileName: string;
  mediaType: string;
  fileSize: number;
  fileHash: string;
  createdAt: string;
  submittedBy: Role;
}

export interface ExecutionRecord {
  txHash: string;
  instanceId: string;
  step: number;
  taskId: TaskId | "create_process";
  taskLabel: string;
  fromState: ProcessState | null;
  toState: ProcessState;
  role: Role;
  evidenceManifestHash: string | null;
  evidenceManifest: EvidenceManifest | null;
  submittedAt: string;
  confirmedAt: string;
  status: "confirmed";
  /** Payment key hash the datum assigns to the acting role (chain-derived records only). */
  actorKeyHash?: string;
  blockHeight?: number | null;
}

/** Payment key hash per role. Empty or missing entries default to the creating wallet. */
export type RoleAssignments = Partial<Record<Role, string>>;

export interface ExecuteTaskCommand {
  instanceId: string;
  taskId: TaskId;
  role: Role;
  file?: File;
}
