use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/primitive/bytearray
use generic/types.{ProcessModel, Transition}

/// The transition a task performs from the given state, if the model has one.
pub fn find_transition(
  model: ProcessModel,
  state: ByteArray,
  task: ByteArray,
) -> Option<Transition> {
  list.find(model.transitions, fn(t) { t.task == task && t.from == state })
}

/// The participant who must sign a transition, by the transition's role index.
pub fn signer_for(
  transition: Transition,
  participants: List<VerificationKeyHash>,
) -> Option<VerificationKeyHash> {
  list.at(participants, transition.role)
}

/// An instance names exactly one 28-byte key hash per model role.
pub fn valid_participants(
  model: ProcessModel,
  participants: List<VerificationKeyHash>,
) -> Bool {
  list.length(participants) == model.role_count && list.all(
    participants,
    fn(p) { bytearray.length(p) == 28 },
  )
}

/// Evidence rule: a 32-byte commitment when the task requires evidence,
/// otherwise an empty one.
pub fn evidence_ok(transition: Transition, evidence_hash: ByteArray) -> Bool {
  if transition.evidence_required {
    bytearray.length(evidence_hash) == 32
  } else {
    evidence_hash == ""
  }
}

// ## Tests on a small model

const sample: ProcessModel =
  ProcessModel {
    model_hash: #"2020202020202020202020202020202020202020202020202020202020202020",
    initial_state: "draft",
    role_count: 2,
    transitions: [
      Transition {
        task: "submit",
        from: "draft",
        to: "submitted",
        role: 0,
        evidence_required: True,
      },
      Transition {
        task: "approve",
        from: "submitted",
        to: "approved",
        role: 1,
        evidence_required: False,
      },
    ],
  }

test finds_task_from_its_source_state() {
  when find_transition(sample, "draft", "submit") is {
    Some(t) -> t.to == "submitted"
    None -> False
  }
}

test task_from_wrong_state_is_not_found() {
  find_transition(sample, "draft", "approve") == None
}

test unknown_task_is_not_found() {
  find_transition(sample, "submitted", "archive") == None
}

test signer_is_picked_by_role_index() {
  expect Some(t) = find_transition(sample, "submitted", "approve")
  signer_for(t, [#"01", #"02"]) == Some(#"02")
}

test missing_participant_gives_no_signer() {
  expect Some(t) = find_transition(sample, "submitted", "approve")
  signer_for(t, [#"01"]) == None
}

test participants_must_match_role_count() {
  let k = #"01010101010101010101010101010101010101010101010101010101"
  valid_participants(sample, [k, k]) && !valid_participants(sample, [k]) && !valid_participants(
    sample,
    [k, #"0102"],
  )
}
