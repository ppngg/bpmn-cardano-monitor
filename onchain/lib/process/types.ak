use aiken/crypto.{VerificationKeyHash}

pub type ProcessState {
  Draft
  Submitted
  UnderReview
  RevisionRequested
  Approved
  Archived
  Rejected
  Withdrawn
}

pub type Task {
  SubmitDocument
  StartReview
  RequestRevision
  ResubmitDocument
  ApproveDocument
  ArchiveDocument
  RejectDocument
  WithdrawDocument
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
  /// Key that paid the deposit at creation and gets it back when the process
  /// is closed.
  depositor: VerificationKeyHash,
}

pub type ProcessRedeemer {
  Execute { task: Task, evidence_hash: ByteArray }
  /// Ends a finished process: burns the token and returns the deposit.
  Close
  /// Ends a stuck process before its end state: burns the token and returns the
  /// deposit, like Close, but the manager has to agree as well.
  Cancel
}

pub type MintRedeemer {
  MintProcess
  BurnProcess
}
