use cardano/address.{from_script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction, placeholder}
use process/types.{
  ApproveDocument, Approved, ArchiveDocument, Archived, Draft, Execute,
  MintProcess, ProcessDatum, ProcessState, RequestRevision, ResubmitDocument,
  RevisionRequested, StartReview, SubmitDocument, Submitted, Task, UnderReview,
}
use process as contract

const policy_id: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

const other_policy_id: PolicyId =
  #"99999999999999999999999999999999999999999999999999999999"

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

const applicant = #"01010101010101010101010101010101010101010101010101010101"
const reviewer = #"02020202020202020202020202020202020202020202020202020202"
const manager = #"03030303030303030303030303030303030303030303030303030303"
const archivist = #"04040404040404040404040404040404040404040404040404040404"
const attacker = #"05050505050505050505050505050505050505050505050505050505"

const instance_id =
  #"1010101010101010101010101010101010101010101010101010101010101010"

const model_hash =
  #"2020202020202020202020202020202020202020202020202020202020202020"

const evidence_hash =
  #"3030303030303030303030303030303030303030303030303030303030303030"

fn datum(state: ProcessState, step: Int, evidence: ByteArray) -> ProcessDatum {
  ProcessDatum {
    instance_id,
    model_hash,
    state,
    step,
    applicant,
    reviewer,
    manager,
    archivist,
    latest_evidence_hash: evidence,
  }
}

fn state_value(policy: PolicyId, name: AssetName, amount: Int) -> Value {
  assets.add(
    assets.from_lovelace(3_000_000),
    policy,
    name,
    amount,
  )
}

fn state_output(
  address_policy: PolicyId,
  value: Value,
  next: ProcessDatum,
) -> Output {
  Output {
    address: from_script(address_policy),
    value,
    datum: InlineDatum(next),
    reference_script: None,
  }
}

fn spend_tx(
  current: ProcessDatum,
  input_value: Value,
  outputs: List<Output>,
  signers: List<ByteArray>,
  minted: Value,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: state_ref,
        output: state_output(policy_id, input_value, current),
      },
    ],
    outputs,
    extra_signatories: signers,
    mint: minted,
  }
}

fn valid_transition(
  from: ProcessState,
  to: ProcessState,
  step: Int,
  task: Task,
  signer: ByteArray,
  evidence: ByteArray,
) -> Bool {
  let current = datum(from, step, if step == 0 { "" } else { evidence_hash })
  let next = datum(to, step + 1, evidence)
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(
    current,
    value,
    [state_output(policy_id, value, next)],
    [signer],
    assets.zero,
  )
  contract.process_state.spend(
    seed_ref,
    token_name,
    Some(current),
    Execute { task, evidence_hash: evidence },
    state_ref,
    tx,
  )
}

fn initial_datum() -> ProcessDatum {
  datum(Draft, 0, "")
}

fn mint_tx(
  include_seed: Bool,
  minted: Value,
  outputs: List<Output>,
) -> Transaction {
  let inputs =
    if include_seed {
      [
        Input {
          output_reference: seed_ref,
          output: Output {
            address: from_script(other_policy_id),
            value: assets.from_lovelace(5_000_000),
            datum: InlineDatum(0),
            reference_script: None,
          },
        },
      ]
    } else {
      []
    }
  Transaction { ..placeholder, inputs, outputs, mint: minted }
}

// --- One-shot minting policy -------------------------------------------------

test mint_initial_process_succeeds() {
  let minted = assets.from_asset(policy_id, token_name, 1)
  let output = state_output(policy_id, state_value(policy_id, token_name, 1), initial_datum())
  contract.process_state.mint(
    seed_ref,
    token_name,
    MintProcess,
    policy_id,
    mint_tx(True, minted, [output]),
  )
}

test mint_without_seed_fails() fail {
  let minted = assets.from_asset(policy_id, token_name, 1)
  let output = state_output(policy_id, state_value(policy_id, token_name, 1), initial_datum())
  contract.process_state.mint(
    seed_ref,
    token_name,
    MintProcess,
    policy_id,
    mint_tx(False, minted, [output]),
  )
}

test mint_wrong_quantity_fails() fail {
  let minted = assets.from_asset(policy_id, token_name, 2)
  let output = state_output(policy_id, state_value(policy_id, token_name, 2), initial_datum())
  contract.process_state.mint(seed_ref, token_name, MintProcess, policy_id, mint_tx(True, minted, [output]))
}

test mint_extra_asset_name_fails() fail {
  let minted =
    assets.add(
      assets.from_asset(policy_id, token_name, 1),
      policy_id,
      "IMPOSTOR",
      1,
    )
  let output = state_output(policy_id, state_value(policy_id, token_name, 1), initial_datum())
  contract.process_state.mint(seed_ref, token_name, MintProcess, policy_id, mint_tx(True, minted, [output]))
}

test mint_to_wrong_script_fails() fail {
  let minted = assets.from_asset(policy_id, token_name, 1)
  let output = state_output(other_policy_id, state_value(policy_id, token_name, 1), initial_datum())
  contract.process_state.mint(seed_ref, token_name, MintProcess, policy_id, mint_tx(True, minted, [output]))
}

test mint_non_initial_state_fails() fail {
  let minted = assets.from_asset(policy_id, token_name, 1)
  let output = state_output(
    policy_id,
    state_value(policy_id, token_name, 1),
    datum(Submitted, 1, evidence_hash),
  )
  contract.process_state.mint(seed_ref, token_name, MintProcess, policy_id, mint_tx(True, minted, [output]))
}

test mint_duplicate_state_outputs_fails() fail {
  let minted = assets.from_asset(policy_id, token_name, 1)
  let output = state_output(policy_id, state_value(policy_id, token_name, 1), initial_datum())
  contract.process_state.mint(seed_ref, token_name, MintProcess, policy_id, mint_tx(True, minted, [output, output]))
}

// --- Positive lifecycle transitions -----------------------------------------

test submit_document_succeeds() {
  valid_transition(Draft, Submitted, 0, SubmitDocument, applicant, evidence_hash)
}

test start_review_succeeds_without_evidence() {
  valid_transition(Submitted, UnderReview, 1, StartReview, reviewer, "")
}

test request_revision_succeeds() {
  valid_transition(UnderReview, RevisionRequested, 2, RequestRevision, reviewer, evidence_hash)
}

test resubmit_document_succeeds() {
  valid_transition(RevisionRequested, Submitted, 3, ResubmitDocument, applicant, evidence_hash)
}

test approve_document_succeeds() {
  valid_transition(UnderReview, Approved, 2, ApproveDocument, manager, evidence_hash)
}

test archive_document_succeeds_without_evidence() {
  valid_transition(Approved, Archived, 3, ArchiveDocument, archivist, "")
}

// --- Boolean-toggle security tests ------------------------------------------

test illegal_transition_fails() fail {
  valid_transition(Draft, Approved, 0, ApproveDocument, manager, evidence_hash)
}

test wrong_signer_fails() fail {
  valid_transition(Draft, Submitted, 0, SubmitDocument, attacker, evidence_hash)
}

test required_evidence_missing_fails() fail {
  valid_transition(Draft, Submitted, 0, SubmitDocument, applicant, "")
}

test unexpected_evidence_on_review_fails() fail {
  valid_transition(Submitted, UnderReview, 1, StartReview, reviewer, evidence_hash)
}

test wrong_step_increment_fails() fail {
  let current = datum(Draft, 0, "")
  let next = datum(Submitted, 2, evidence_hash)
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, value, [state_output(policy_id, value, next)], [applicant], assets.zero)
  contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test changed_instance_id_fails() {
  let current = datum(Draft, 0, "")
  let next = ProcessDatum { ..datum(Submitted, 1, evidence_hash), instance_id: model_hash }
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, value, [state_output(policy_id, value, next)], [applicant], assets.zero)
  !contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test changed_model_hash_fails() {
  let current = datum(Draft, 0, "")
  let next = ProcessDatum { ..datum(Submitted, 1, evidence_hash), model_hash: instance_id }
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, value, [state_output(policy_id, value, next)], [applicant], assets.zero)
  !contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test changed_role_credential_fails() {
  let current = datum(Draft, 0, "")
  let next = ProcessDatum { ..datum(Submitted, 1, evidence_hash), manager: attacker }
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, value, [state_output(policy_id, value, next)], [applicant], assets.zero)
  !contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test missing_thread_token_in_input_fails() fail {
  let current = datum(Draft, 0, "")
  let next = datum(Submitted, 1, evidence_hash)
  let input_value = assets.from_lovelace(3_000_000)
  let output_value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, input_value, [state_output(policy_id, output_value, next)], [applicant], assets.zero)
  contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test missing_continuing_output_fails() fail {
  let current = datum(Draft, 0, "")
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, value, [], [applicant], assets.zero)
  contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test duplicate_continuing_outputs_fail() fail {
  let current = datum(Draft, 0, "")
  let next = datum(Submitted, 1, evidence_hash)
  let value = state_value(policy_id, token_name, 1)
  let output = state_output(policy_id, value, next)
  let tx = spend_tx(current, value, [output, output], [applicant], assets.zero)
  contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test changed_locked_value_fails() {
  let current = datum(Draft, 0, "")
  let next = datum(Submitted, 1, evidence_hash)
  let input_value = state_value(policy_id, token_name, 1)
  let output_value =
    assets.add(
      assets.from_lovelace(3_000_001),
      policy_id,
      token_name,
      1,
    )
  let tx = spend_tx(current, input_value, [state_output(policy_id, output_value, next)], [applicant], assets.zero)
  !contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test minting_thread_token_during_transition_fails() fail {
  let current = datum(Draft, 0, "")
  let next = datum(Submitted, 1, evidence_hash)
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(
    current,
    value,
    [state_output(policy_id, value, next)],
    [applicant],
    assets.from_asset(policy_id, token_name, 1),
  )
  contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

test transition_after_archive_fails() fail {
  valid_transition(Archived, Submitted, 4, SubmitDocument, applicant, evidence_hash)
}
