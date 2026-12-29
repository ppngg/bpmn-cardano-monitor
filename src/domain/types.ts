export type ProcessState =
  | "draft"
  | "submitted"
  | "under_review"
  | "revision_requested"
  | "approved"
  | "archived"
  | "rejected"
  | "withdrawn";

export type Role = "applicant" | "reviewer" | "manager" | "archivist";

/** Who performed a recorded step. The depositor creates, closes and cancels a process; it need not hold a role. */
export type Actor = Role | "depositor";

export type TaskId =
  | "submit_document"
  | "start_review"
  | "request_revision"
  | "resubmit_document"
  | "approve_document"
  | "archive_document"
  | "reject_document"
  | "withdraw_document";

export interface TransitionDefinition {
  taskId: TaskId;
  label: string;
  from: ProcessState;
  to: ProcessState;
  /** The role that initiates the task: it builds the transaction and pays its fee. */
  role: Role;
  /** Every role that must sign, the initiating role first. */
  signers: Role[];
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
  /** The transaction that burned the token and returned the deposit, once the process is closed or cancelled. */
  closedTxHash?: string | null;
}

export interface EvidenceFile {
  fileHash: string;
  fileName: string;
  fileSize: number;
  mediaType: string;
}

interface ManifestBinding {
  processInstanceId: string;
  stepNumber: number;
  taskId: TaskId;
  createdAt: string;
  submittedBy: Role;
}

/** Version 1 binds exactly one file. Still read, because older processes on the chain commit to it. */
export interface EvidenceManifestV1 extends ManifestBinding, EvidenceFile {
  schemaVersion: 1;
}

/** Version 2 binds one or more files to a step. */
export interface EvidenceManifestV2 extends ManifestBinding {
  schemaVersion: 2;
  files: EvidenceFile[];
}

export type EvidenceManifest = EvidenceManifestV1 | EvidenceManifestV2;

export interface ExecutionRecord {
  txHash: string;
  instanceId: string;
  step: number;
  taskId: TaskId | "create_process" | "close_process" | "cancel_process";
  taskLabel: string;
  fromState: ProcessState | null;
  toState: ProcessState;
  role: Actor;
  evidenceManifestHash: string | null;
  evidenceManifest: EvidenceManifest | null;
  submittedAt: string;
  confirmedAt: string;
  status: "confirmed";
  /** Payment key hash the datum assigns to the acting role (chain-derived records only). */
  actorKeyHash?: string;
  /** Every role that had to sign this step, the initiating role first. */
  signers?: Actor[];
  blockHeight?: number | null;
}

/** Payment key hash per role. Empty or missing entries default to the creating wallet. */
export type RoleAssignments = Partial<Record<Role, string>>;

export interface ExecuteTaskCommand {
  instanceId: string;
  taskId: TaskId;
  role: Role;
  files?: File[];
}
