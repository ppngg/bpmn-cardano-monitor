use cardano/address.{Address, VerificationKey, from_script}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction, placeholder}
use process/types.{
  ApproveDocument, Approved, ArchiveDocument, Archived, BurnProcess, Cancel, Close,
  Draft, Execute, MintProcess, ProcessDatum, ProcessRedeemer, ProcessState, RejectDocument,
  Rejected, RequestRevision, ResubmitDocument, RevisionRequested, StartReview,
  SubmitDocument, Submitted, Task, UnderReview, WithdrawDocument, Withdrawn,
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
const depositor = #"06060606060606060606060606060606060606060606060606060606"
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
    depositor,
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
  signers: List<ByteArray>,
  evidence: ByteArray,
) -> Bool {
  let current = datum(from, step, if step == 0 { "" } else { evidence_hash })
  let next = datum(to, step + 1, evidence)
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(
    current,
    value,
    [state_output(policy_id, value, next)],
    signers,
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
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    mint: minted,
    extra_signatories: [depositor],
  }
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
  valid_transition(Draft, Submitted, 0, SubmitDocument, [applicant], evidence_hash)
}

test start_review_succeeds_without_evidence() {
  valid_transition(Submitted, UnderReview, 1, StartReview, [reviewer], "")
}

test request_revision_succeeds() {
  valid_transition(UnderReview, RevisionRequested, 2, RequestRevision, [reviewer], evidence_hash)
}

test resubmit_document_succeeds() {
  valid_transition(RevisionRequested, Submitted, 3, ResubmitDocument, [applicant], evidence_hash)
}

test approve_document_succeeds() {
  valid_transition(UnderReview, Approved, 2, ApproveDocument, [reviewer, manager], evidence_hash)
}

test archive_document_succeeds_with_archive_record() {
  valid_transition(Approved, Archived, 3, ArchiveDocument, [archivist, manager], evidence_hash)
}

test reject_document_succeeds() {
  valid_transition(UnderReview, Rejected, 2, RejectDocument, [reviewer, manager], evidence_hash)
}

test withdraw_document_succeeds_without_evidence() {
  valid_transition(RevisionRequested, Withdrawn, 3, WithdrawDocument, [applicant], "")
}

// --- Tasks with two signatures ------------------------------------------------

test approve_with_reviewer_only_fails() fail {
  valid_transition(UnderReview, Approved, 2, ApproveDocument, [reviewer], evidence_hash)
}

test approve_with_manager_only_fails() fail {
  valid_transition(UnderReview, Approved, 2, ApproveDocument, [manager], evidence_hash)
}

test approve_with_outsider_as_second_signer_fails() fail {
  valid_transition(UnderReview, Approved, 2, ApproveDocument, [reviewer, attacker], evidence_hash)
}

test reject_with_reviewer_only_fails() fail {
  valid_transition(UnderReview, Rejected, 2, RejectDocument, [reviewer], evidence_hash)
}

test reject_with_manager_only_fails() fail {
  valid_transition(UnderReview, Rejected, 2, RejectDocument, [manager], evidence_hash)
}

test archive_with_archivist_only_fails() fail {
  valid_transition(Approved, Archived, 3, ArchiveDocument, [archivist], evidence_hash)
}

test archive_with_manager_only_fails() fail {
  valid_transition(Approved, Archived, 3, ArchiveDocument, [manager], evidence_hash)
}

test archive_without_archive_record_fails() fail {
  valid_transition(Approved, Archived, 3, ArchiveDocument, [archivist, manager], "")
}

// --- Creation: exact deposit, role keys, depositor ----------------------------

fn mint_with(value: Value, initial: ProcessDatum, signers: List<ByteArray>) -> Bool {
  let tx = mint_tx(
    True,
    assets.from_asset(policy_id, token_name, 1),
    [state_output(policy_id, value, initial)],
  )
  contract.process_state.mint(
    seed_ref,
    token_name,
    MintProcess,
    policy_id,
    Transaction { ..tx, extra_signatories: signers },
  )
}

fn deposit_of(lovelace: Int) -> Value {
  assets.add(assets.from_lovelace(lovelace), policy_id, token_name, 1)
}

test create_with_exact_deposit_succeeds() {
  mint_with(deposit_of(3_000_000), initial_datum(), [depositor])
}

// 1.95 ADA is enough for the creation output but not for a later state that
// carries an evidence hash, so the process would get stuck.
test create_with_too_small_deposit_fails() fail {
  mint_with(deposit_of(1_950_000), initial_datum(), [depositor])
}

test create_with_one_lovelace_less_fails() fail {
  mint_with(deposit_of(2_999_999), initial_datum(), [depositor])
}

test create_with_larger_deposit_fails() fail {
  mint_with(deposit_of(10_000_000), initial_datum(), [depositor])
}

test create_with_foreign_token_fails() fail {
  mint_with(
    assets.add(deposit_of(3_000_000), other_policy_id, "X", 1),
    initial_datum(),
    [depositor],
  )
}

test create_with_shared_role_key_fails() fail {
  mint_with(
    deposit_of(3_000_000),
    ProcessDatum { ..initial_datum(), manager: reviewer },
    [depositor],
  )
}

test create_with_short_role_key_fails() fail {
  mint_with(
    deposit_of(3_000_000),
    ProcessDatum { ..initial_datum(), archivist: #"0404" },
    [depositor],
  )
}

test create_without_depositor_signature_fails() fail {
  mint_with(deposit_of(3_000_000), initial_datum(), [applicant])
}

test create_by_a_role_holder_succeeds() {
  mint_with(
    deposit_of(3_000_000),
    ProcessDatum { ..initial_datum(), depositor: applicant },
    [applicant],
  )
}

test changed_depositor_fails() {
  let current = datum(Draft, 0, "")
  let next = ProcessDatum { ..datum(Submitted, 1, evidence_hash), depositor: attacker }
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, value, [state_output(policy_id, value, next)], [applicant], assets.zero)
  !contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: SubmitDocument, evidence_hash }, state_ref, tx)
}

// --- Closing: burn and return ---------------------------------------------------

fn payment(key: ByteArray, lovelace: Int) -> Output {
  Output {
    address: Address { payment_credential: VerificationKey(key), stake_credential: None },
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn burn(amount: Int) -> Value {
  assets.from_asset(policy_id, token_name, 0 - amount)
}

/// The whole closing transaction: the ledger runs the spend and the mint
/// handler, so both have to accept it.
fn close(
  state: ProcessState,
  outputs: List<Output>,
  signers: List<ByteArray>,
  minted: Value,
) -> Bool {
  end_with(Close, state, outputs, signers, minted)
}

fn end_with(
  redeemer: ProcessRedeemer,
  state: ProcessState,
  outputs: List<Output>,
  signers: List<ByteArray>,
  minted: Value,
) -> Bool {
  let current = datum(state, 5, evidence_hash)
  let tx = spend_tx(current, state_value(policy_id, token_name, 1), outputs, signers, minted)
  contract.process_state.spend(seed_ref, token_name, Some(current), redeemer, state_ref, tx) && contract.process_state.mint(
    seed_ref,
    token_name,
    BurnProcess,
    policy_id,
    tx,
  )
}

test close_archived_process_succeeds() {
  close(Archived, [payment(depositor, 3_000_000)], [depositor], burn(1))
}

test close_rejected_process_succeeds() {
  close(Rejected, [payment(depositor, 3_000_000)], [depositor], burn(1))
}

test close_withdrawn_process_succeeds() {
  close(Withdrawn, [payment(depositor, 3_000_000)], [depositor], burn(1))
}

test close_draft_fails() fail {
  close(Draft, [payment(depositor, 3_000_000)], [depositor], burn(1))
}

test close_under_review_fails() fail {
  close(UnderReview, [payment(depositor, 3_000_000)], [depositor], burn(1))
}

test close_approved_before_archive_fails() fail {
  close(Approved, [payment(depositor, 3_000_000)], [depositor], burn(1))
}

test burn_without_return_fails() fail {
  close(Archived, [payment(attacker, 3_000_000)], [depositor], burn(1))
}

test burn_with_partial_return_fails() fail {
  close(Archived, [payment(depositor, 2_999_999)], [depositor], burn(1))
}

test return_without_burn_fails() {
  // Only the spend handler runs here, because nothing is minted or burned.
  let current = datum(Archived, 5, evidence_hash)
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(
    current,
    value,
    [payment(depositor, 3_000_000), Output { ..payment(depositor, 2_000_000), value }],
    [depositor],
    assets.zero,
  )
  !contract.process_state.spend(seed_ref, token_name, Some(current), Close, state_ref, tx)
}

test close_without_depositor_signature_fails() fail {
  close(Archived, [payment(depositor, 3_000_000)], [archivist, manager], burn(1))
}

test close_while_minting_fails() fail {
  close(Archived, [payment(depositor, 3_000_000)], [depositor], burn(-1))
}

test close_burning_two_fails() fail {
  close(Archived, [payment(depositor, 3_000_000)], [depositor], burn(2))
}

test burn_during_a_task_fails() fail {
  let current = datum(Approved, 3, evidence_hash)
  let next = datum(Archived, 4, evidence_hash)
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(current, value, [state_output(policy_id, value, next)], [archivist, manager], burn(1))
  contract.process_state.spend(seed_ref, token_name, Some(current), Execute { task: ArchiveDocument, evidence_hash }, state_ref, tx)
}

test burn_redeemer_cannot_mint_fails() {
  !contract.process_state.mint(
    seed_ref,
    token_name,
    BurnProcess,
    policy_id,
    mint_tx(True, assets.from_asset(policy_id, token_name, 1), [state_output(policy_id, state_value(policy_id, token_name, 1), initial_datum())]),
  )
}

// --- Cancelling a stuck process: burn and return, with the manager's agreement ---

fn cancel(state: ProcessState, outputs: List<Output>, signers: List<ByteArray>, minted: Value) -> Bool {
  end_with(Cancel, state, outputs, signers, minted)
}

test cancel_succeeds_in_every_state_before_the_end() {
  let works = fn(state) { cancel(state, [payment(depositor, 3_000_000)], [depositor, manager], burn(1)) }
  works(Draft) && works(Submitted) && works(UnderReview) && works(RevisionRequested) && works(Approved)
}

test cancel_archived_process_fails() fail {
  cancel(Archived, [payment(depositor, 3_000_000)], [depositor, manager], burn(1))
}

test cancel_rejected_process_fails() fail {
  cancel(Rejected, [payment(depositor, 3_000_000)], [depositor, manager], burn(1))
}

test cancel_withdrawn_process_fails() fail {
  cancel(Withdrawn, [payment(depositor, 3_000_000)], [depositor, manager], burn(1))
}

test cancel_by_depositor_alone_fails() fail {
  cancel(UnderReview, [payment(depositor, 3_000_000)], [depositor], burn(1))
}

test cancel_by_manager_alone_fails() fail {
  cancel(UnderReview, [payment(depositor, 3_000_000)], [manager], burn(1))
}

test cancel_by_depositor_and_reviewer_fails() fail {
  cancel(UnderReview, [payment(depositor, 3_000_000)], [depositor, reviewer], burn(1))
}

test cancel_paying_somebody_else_fails() fail {
  cancel(UnderReview, [payment(manager, 3_000_000)], [depositor, manager], burn(1))
}

test cancel_with_partial_return_fails() fail {
  cancel(UnderReview, [payment(depositor, 2_999_999)], [depositor, manager], burn(1))
}

test cancel_without_burn_fails() {
  let current = datum(UnderReview, 2, "")
  let value = state_value(policy_id, token_name, 1)
  let tx = spend_tx(
    current,
    value,
    [payment(depositor, 3_000_000), Output { ..payment(depositor, 2_000_000), value }],
    [depositor, manager],
    assets.zero,
  )
  !contract.process_state.spend(seed_ref, token_name, Some(current), Cancel, state_ref, tx)
}

test create_with_manager_as_depositor_fails() fail {
  mint_with(deposit_of(3_000_000), ProcessDatum { ..initial_datum(), depositor: manager }, [manager])
}

// --- Boolean-toggle security tests ------------------------------------------

test illegal_transition_fails() fail {
  valid_transition(Draft, Approved, 0, ApproveDocument, [reviewer, manager], evidence_hash)
}

test wrong_signer_fails() fail {
  valid_transition(Draft, Submitted, 0, SubmitDocument, [attacker], evidence_hash)
}

test required_evidence_missing_fails() fail {
  valid_transition(Draft, Submitted, 0, SubmitDocument, [applicant], "")
}

test unexpected_evidence_on_review_fails() fail {
  valid_transition(Submitted, UnderReview, 1, StartReview, [reviewer], evidence_hash)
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
  valid_transition(Archived, Submitted, 4, SubmitDocument, [applicant], evidence_hash)
}
