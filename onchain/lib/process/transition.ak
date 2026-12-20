use aiken/crypto.{VerificationKeyHash}
use process/types.{
  ApproveDocument, ArchiveDocument, Draft, ProcessState, RequestRevision,
  ResubmitDocument, StartReview, SubmitDocument, Submitted, Task, UnderReview,
  RevisionRequested, Approved, Archived,
}

pub fn next_state(state: ProcessState, task: Task) -> Option<ProcessState> {
  when (state, task) is {
    (Draft, SubmitDocument) -> Some(Submitted)
    (Submitted, StartReview) -> Some(UnderReview)
    (UnderReview, RequestRevision) -> Some(RevisionRequested)
    (RevisionRequested, ResubmitDocument) -> Some(Submitted)
    (UnderReview, ApproveDocument) -> Some(Approved)
    (Approved, ArchiveDocument) -> Some(Archived)
    _ -> None
  }
}

pub fn required_signer(
  task: Task,
  applicant: VerificationKeyHash,
  reviewer: VerificationKeyHash,
  manager: VerificationKeyHash,
  archivist: VerificationKeyHash,
) -> VerificationKeyHash {
  when task is {
    SubmitDocument -> applicant
    StartReview -> reviewer
    RequestRevision -> reviewer
    ResubmitDocument -> applicant
    ApproveDocument -> manager
    ArchiveDocument -> archivist
  }
}

pub fn requires_evidence(task: Task) -> Bool {
  when task is {
    SubmitDocument -> True
    RequestRevision -> True
    ResubmitDocument -> True
    ApproveDocument -> True
    _ -> False
  }
}

test legal_submission_transition() {
  next_state(Draft, SubmitDocument) == Some(Submitted)
}

test illegal_draft_approval_is_rejected() {
  next_state(Draft, ApproveDocument) == None
}

test revision_loop_returns_to_submitted() {
  next_state(RevisionRequested, ResubmitDocument) == Some(Submitted)
}

test evidence_policy_distinguishes_tasks() {
  requires_evidence(ApproveDocument) && !requires_evidence(StartReview)
}
