use aiken/crypto.{VerificationKeyHash}
use process/types.{
  ApproveDocument, Approved, ArchiveDocument, Archived, Draft, ProcessDatum,
  ProcessState, RejectDocument, Rejected, RequestRevision, ResubmitDocument,
  RevisionRequested, StartReview, SubmitDocument, Submitted, Task, UnderReview,
  WithdrawDocument, Withdrawn,
}

pub fn next_state(state: ProcessState, task: Task) -> Option<ProcessState> {
  when (state, task) is {
    (Draft, SubmitDocument) -> Some(Submitted)
    (Submitted, StartReview) -> Some(UnderReview)
    (UnderReview, RequestRevision) -> Some(RevisionRequested)
    (RevisionRequested, ResubmitDocument) -> Some(Submitted)
    (RevisionRequested, WithdrawDocument) -> Some(Withdrawn)
    (UnderReview, ApproveDocument) -> Some(Approved)
    (UnderReview, RejectDocument) -> Some(Rejected)
    (Approved, ArchiveDocument) -> Some(Archived)
    _ -> None
  }
}

/// Every key in the list must sign the task. The first one belongs to the
/// participant who initiates the task in the BPMN choreography.
pub fn required_signers(
  task: Task,
  datum: ProcessDatum,
) -> List<VerificationKeyHash> {
  when task is {
    SubmitDocument -> [datum.applicant]
    StartReview -> [datum.reviewer]
    RequestRevision -> [datum.reviewer]
    ResubmitDocument -> [datum.applicant]
    WithdrawDocument -> [datum.applicant]
    ApproveDocument -> [datum.reviewer, datum.manager]
    RejectDocument -> [datum.reviewer, datum.manager]
    ArchiveDocument -> [datum.archivist, datum.manager]
  }
}

pub fn requires_evidence(task: Task) -> Bool {
  when task is {
    SubmitDocument -> True
    RequestRevision -> True
    ResubmitDocument -> True
    ApproveDocument -> True
    RejectDocument -> True
    ArchiveDocument -> True
    _ -> False
  }
}

/// The end events of the model. Only these states can be closed.
pub fn is_end_state(state: ProcessState) -> Bool {
  when state is {
    Archived -> True
    Rejected -> True
    Withdrawn -> True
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

test only_end_states_can_be_closed() {
  is_end_state(Archived) && is_end_state(Rejected) && is_end_state(Withdrawn) && !is_end_state(
    Draft,
  ) && !is_end_state(Submitted) && !is_end_state(UnderReview) && !is_end_state(
    RevisionRequested,
  ) && !is_end_state(Approved)
}
