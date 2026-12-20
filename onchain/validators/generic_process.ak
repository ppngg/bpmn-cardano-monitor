use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use generic/model
use generic/types.{
  ExecuteTask, GenericDatum, GenericMintRedeemer, GenericRedeemer, ProcessModel,
  StartProcess,
}

/// Model-independent version of `process.process_state`. The transition table
/// is not written in Aiken: it is the compiled BPMN model, passed in as the
/// `process_model` parameter. Any model in the supported BPMN subset runs on
/// this one validator without changing or recompiling its code; only the
/// applied parameters differ, and with them the script hash (policy ID).
validator generic_process(
  seed_ref: OutputReference,
  token_name: AssetName,
  process_model: ProcessModel,
) {
  mint(redeemer: GenericMintRedeemer, policy_id: PolicyId, tx: Transaction) {
    let StartProcess = redeemer

    // Exactly one asset name and one token under this policy.
    expect [Pair(minted_name, minted_amount)] = tx.mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
    expect minted_name == token_name
    expect minted_amount == 1

    // One-shot: the seed UTxO must be spent.
    expect list.any(tx.inputs, fn(input) { input.output_reference == seed_ref })

    // The token starts exactly one state output at this script.
    expect [initial_output] = list.filter(
      tx.outputs,
      fn(output) {
        assets.quantity_of(output.value, policy_id, token_name) == 1
      },
    )
    expect Script(output_script_hash) = initial_output.address.payment_credential
    expect output_script_hash == policy_id
    expect InlineDatum(raw_initial_datum) = initial_output.datum
    expect initial: GenericDatum = raw_initial_datum

    initial.state == process_model.initial_state && initial.step == 0 && bytearray.length(
      initial.instance_id,
    ) == 32 && initial.model_hash == process_model.model_hash && model.valid_participants(
      process_model,
      initial.participants,
    ) && initial.latest_evidence_hash == ""
  }

  spend(
    datum: Option<GenericDatum>,
    redeemer: GenericRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(current) = datum
    expect current.step >= 0
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    let own_address = own_input.output.address
    expect Script(policy_id) = own_address.payment_credential

    // Authenticate the input before trusting the datum.
    expect
      assets.quantity_of(own_input.output.value, policy_id, token_name) == 1
    expect assets.quantity_of(tx.mint, policy_id, token_name) == 0

    let ExecuteTask { task, evidence_hash } = redeemer
    // The task must leave the current state according to the model.
    expect Some(transition) = model.find_transition(
      process_model,
      current.state,
      task,
    )
    expect Some(signer) = model.signer_for(transition, current.participants)
    expect list.has(tx.extra_signatories, signer)
    expect model.evidence_ok(transition, evidence_hash)

    expect [continuing_output] = list.filter(
      tx.outputs,
      fn(output) {
        output.address == own_address && assets.quantity_of(
          output.value,
          policy_id,
          token_name,
        ) == 1
      },
    )
    expect InlineDatum(raw_datum) = continuing_output.datum
    expect next: GenericDatum = raw_datum

    next.instance_id == current.instance_id && next.model_hash == current.model_hash && next.participants == current.participants && next.state == transition.to && next.step == current.step + 1 && next.latest_evidence_hash == evidence_hash && continuing_output.value == own_input.output.value
  }

  else(_) {
    fail
  }
}
