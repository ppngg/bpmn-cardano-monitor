use aiken/collection/list
use cardano/address.{from_script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use generic/types.{
  ExecuteTask, GenericDatum, ProcessModel, StartProcess, Transition,
}
use generic_process as contract

// The same validator code is exercised with two different compiled models:
// document-approval-v1 (6 tasks, 4 roles, revision loop) and
// purchase-request-v1 (5 tasks, 3 roles, two end states).

const policy_id: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

const token_name: AssetName = "PROCESS"

const seed_ref: OutputReference =
  OutputReference {
    transaction_id: #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    output_index: 0,
  }

const state_ref: OutputReference =
  OutputReference {
    transaction_id: #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    output_index: 1,
  }

const k1 = #"01010101010101010101010101010101010101010101010101010101"

const k2 = #"02020202020202020202020202020202020202020202020202020202"

const k3 = #"03030303030303030303030303030303030303030303030303030303"

const k4 = #"04040404040404040404040404040404040404040404040404040404"

const attacker = #"05050505050505050505050505050505050505050505050505050505"

const instance_id =
  #"1010101010101010101010101010101010101010101010101010101010101010"

const evidence =
  #"3030303030303030303030303030303030303030303030303030303030303030"

fn t(task: ByteArray, from: ByteArray, to: ByteArray, role: Int, ev: Bool) {
  Transition { task, from, to, role, evidence_required: ev }
}

// Roles: applicant 0, reviewer 1, manager 2, archivist 3.
const document_approval: ProcessModel =
  ProcessModel {
    model_hash: #"7d302e1c00000000000000000000000000000000000000000000000000004164",
    initial_state: "draft",
    role_count: 4,
    transitions: [
      t("submit_document", "draft", "submitted", 0, True),
      t("start_review", "submitted", "under_review", 1, False),
      t("request_revision", "under_review", "revision_requested", 1, True),
      t("resubmit_document", "revision_requested", "submitted", 0, True),
      t("approve_document", "under_review", "approved", 2, True),
      t("archive_document", "approved", "archived", 3, False),
    ],
  }

// Roles: requester 0, approver 1, buyer 2.
const purchase_request: ProcessModel =
  ProcessModel {
    model_hash: #"8016fe33b241b419242d410222e9974736d3d8f05571c10cc2a11993dd55d7e4",
    initial_state: "draft",
    role_count: 3,
    transitions: [
      t("submit_request", "draft", "submitted", 0, True),
      t("approve_request", "submitted", "approved", 1, True),
      t("reject_request", "submitted", "rejected", 1, True),
      t("place_order", "approved", "ordered", 2, True),
      t("confirm_delivery", "ordered", "closed", 0, True),
    ],
  }

fn participants(m: ProcessModel) -> List<ByteArray> {
  list.take([k1, k2, k3, k4], m.role_count)
}

fn datum(m: ProcessModel, state: ByteArray, step: Int, ev: ByteArray) {
  GenericDatum {
    instance_id,
    model_hash: m.model_hash,
    state,
    step,
    participants: participants(m),
    latest_evidence_hash: ev,
  }
}

fn state_value(amount: Int) -> Value {
  assets.add(assets.from_lovelace(3_000_000), policy_id, token_name, amount)
}

fn state_output(value: Value, d: GenericDatum) -> Output {
  Output {
    address: from_script(policy_id),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn run_spend(
  m: ProcessModel,
  current: GenericDatum,
  task: ByteArray,
  ev: ByteArray,
  outputs: List<Output>,
  signers: List<ByteArray>,
) -> Bool {
  let tx = Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: state_ref,
        output: state_output(state_value(1), current),
      },
    ],
    outputs,
    extra_signatories: signers,
  }
  contract.generic_process.spend(
    seed_ref,
    token_name,
    m,
    Some(current),
    ExecuteTask { task, evidence_hash: ev },
    state_ref,
    tx,
  )
}

/// A well-formed step: the next datum is exactly what the model prescribes.
fn step(
  m: ProcessModel,
  from: ByteArray,
  to: ByteArray,
  n: Int,
  task: ByteArray,
  signer: ByteArray,
  ev: ByteArray,
) -> Bool {
  let current = datum(m, from, n, "")
  let next = datum(m, to, n + 1, ev)
  run_spend(
    m,
    current,
    task,
    ev,
    [state_output(state_value(1), next)],
    [signer],
  )
}

// ## Valid runs of two different models on the same code

test document_approval_full_run_with_revision_loop() {
  let m = document_approval
  and {
    step(m, "draft", "submitted", 0, "submit_document", k1, evidence),
    step(m, "submitted", "under_review", 1, "start_review", k2, ""),
    step(
      m,
      "under_review",
      "revision_requested",
      2,
      "request_revision",
      k2,
      evidence,
    ),
    step(
      m,
      "revision_requested",
      "submitted",
      3,
      "resubmit_document",
      k1,
      evidence,
    ),
    step(m, "submitted", "under_review", 4, "start_review", k2, ""),
    step(m, "under_review", "approved", 5, "approve_document", k3, evidence),
    step(m, "approved", "archived", 6, "archive_document", k4, ""),
  }
}

test purchase_request_happy_path() {
  let m = purchase_request
  and {
    step(m, "draft", "submitted", 0, "submit_request", k1, evidence),
    step(m, "submitted", "approved", 1, "approve_request", k2, evidence),
    step(m, "approved", "ordered", 2, "place_order", k3, evidence),
    step(m, "ordered", "closed", 3, "confirm_delivery", k1, evidence),
  }
}

test purchase_request_rejection_branch() {
  step(
    purchase_request,
    "submitted",
    "rejected",
    1,
    "reject_request",
    k2,
    evidence,
  )
}

// ## Model enforcement

test task_of_another_model_is_rejected() fail {
  // approve_document exists in document_approval, not in purchase_request.
  step(
    purchase_request,
    "submitted",
    "approved",
    1,
    "approve_document",
    k2,
    evidence,
  )
}

test task_from_wrong_state_is_rejected() fail {
  step(purchase_request, "draft", "ordered", 0, "place_order", k3, evidence)
}

test end_state_has_no_way_out() fail {
  step(
    purchase_request,
    "rejected",
    "approved",
    2,
    "approve_request",
    k2,
    evidence,
  )
}

test next_state_must_follow_the_model() fail {
  // approve_request leads to approved, not closed.
  step(
    purchase_request,
    "submitted",
    "closed",
    1,
    "approve_request",
    k2,
    evidence,
  )
}

test wrong_role_signer_is_rejected() fail {
  // place_order is the buyer's (k3); the approver (k2) signs.
  step(purchase_request, "approved", "ordered", 2, "place_order", k2, evidence)
}

test outsider_signer_is_rejected() fail {
  step(
    document_approval,
    "approved",
    "archived",
    6,
    "archive_document",
    attacker,
    "",
  )
}

test missing_required_evidence_is_rejected() fail {
  step(purchase_request, "draft", "submitted", 0, "submit_request", k1, "")
}

test evidence_on_task_without_evidence_is_rejected() fail {
  step(
    document_approval,
    "submitted",
    "under_review",
    1,
    "start_review",
    k2,
    evidence,
  )
}

test malformed_evidence_hash_is_rejected() fail {
  step(purchase_request, "draft", "submitted", 0, "submit_request", k1, #"30")
}

// ## Datum and value integrity

test step_must_increase_by_one() fail {
  let m = purchase_request
  let current = datum(m, "draft", 0, "")
  let next = datum(m, "submitted", 2, evidence)
  run_spend(
    m,
    current,
    "submit_request",
    evidence,
    [state_output(state_value(1), next)],
    [k1],
  )
}

test participants_cannot_be_swapped() fail {
  let m = purchase_request
  let current = datum(m, "approved", 2, "")
  let next = GenericDatum {
    ..datum(m, "ordered", 3, evidence),
    participants: [k1, k2, attacker],
  }
  run_spend(
    m,
    current,
    "place_order",
    evidence,
    [state_output(state_value(1), next)],
    [k3],
  )
}

test model_hash_cannot_change() fail {
  let m = purchase_request
  let current = datum(m, "draft", 0, "")
  let next = GenericDatum {
    ..datum(m, "submitted", 1, evidence),
    model_hash: document_approval.model_hash,
  }
  run_spend(
    m,
    current,
    "submit_request",
    evidence,
    [state_output(state_value(1), next)],
    [k1],
  )
}

test evidence_in_datum_must_match_redeemer() fail {
  let m = purchase_request
  let current = datum(m, "draft", 0, "")
  let next = datum(m, "submitted", 1, instance_id)
  run_spend(
    m,
    current,
    "submit_request",
    evidence,
    [state_output(state_value(1), next)],
    [k1],
  )
}

test state_cannot_be_duplicated() fail {
  let m = purchase_request
  let current = datum(m, "draft", 0, "")
  let next = datum(m, "submitted", 1, evidence)
  run_spend(
    m,
    current,
    "submit_request",
    evidence,
    [state_output(state_value(1), next), state_output(state_value(1), next)],
    [k1],
  )
}

test locked_value_cannot_be_taken() fail {
  let m = purchase_request
  let current = datum(m, "draft", 0, "")
  let next = datum(m, "submitted", 1, evidence)
  let drained = assets.add(
    assets.from_lovelace(1_000_000),
    policy_id,
    token_name,
    1,
  )
  run_spend(
    m,
    current,
    "submit_request",
    evidence,
    [state_output(drained, next)],
    [k1],
  )
}

// ## Starting an instance

fn run_mint(
  m: ProcessModel,
  include_seed: Bool,
  amount: Int,
  initial: GenericDatum,
) -> Bool {
  let seed_input = Input {
    output_reference: seed_ref,
    output: Output {
      address: from_script(
        #"22222222222222222222222222222222222222222222222222222222",
      ),
      value: assets.from_lovelace(10_000_000),
      datum: transaction.NoDatum,
      reference_script: None,
    },
  }
  let tx = Transaction {
    ..placeholder,
    inputs: if include_seed {
      [seed_input]
    } else {
      []
    },
    outputs: [state_output(state_value(amount), initial)],
    mint: assets.from_asset(policy_id, token_name, amount),
  }
  contract.generic_process.mint(
    seed_ref,
    token_name,
    m,
    StartProcess,
    policy_id,
    tx,
  )
}

test start_document_approval_instance() {
  run_mint(document_approval, True, 1, datum(document_approval, "draft", 0, ""))
}

test start_purchase_request_instance() {
  run_mint(purchase_request, True, 1, datum(purchase_request, "draft", 0, ""))
}

test start_needs_the_seed_input() fail {
  run_mint(purchase_request, False, 1, datum(purchase_request, "draft", 0, ""))
}

test start_mints_exactly_one_token() fail {
  run_mint(purchase_request, True, 2, datum(purchase_request, "draft", 0, ""))
}

test start_in_model_initial_state_only() fail {
  run_mint(
    purchase_request,
    True,
    1,
    datum(purchase_request, "approved", 0, ""),
  )
}

test start_with_the_models_hash_only() fail {
  run_mint(
    purchase_request,
    True,
    1,
    GenericDatum {
      ..datum(purchase_request, "draft", 0, ""),
      model_hash: document_approval.model_hash,
    },
  )
}

test start_needs_one_participant_per_role() fail {
  run_mint(
    purchase_request,
    True,
    1,
    GenericDatum {
      ..datum(purchase_request, "draft", 0, ""),
      participants: [k1, k2],
    },
  )
}
