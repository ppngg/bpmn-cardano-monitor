use aiken/crypto.{VerificationKeyHash}

pub type ProcessState {
  Draft
  Submitted
  UnderReview
  RevisionRequested
  Approved
  Archived
}

pub type Task {
  SubmitDocument
  StartReview
  RequestRevision
  ResubmitDocument
  ApproveDocument
  ArchiveDocument
}

pub type ProcessDatum {
  instance_id: ByteArray,
  model_hash: ByteArray,
  state: ProcessState,
  step: Int,
  applicant: VerificationKeyHash,
  reviewer: VerificationKeyHash,
  manager: VerificationKeyHash,
  archivist: VerificationKeyHash,
  latest_evidence_hash: ByteArray,
}

pub type ProcessRedeemer {
  Execute { task: Task, evidence_hash: ByteArray }
}

pub type MintRedeemer {
  MintProcess
}
