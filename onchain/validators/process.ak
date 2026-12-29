use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use deposit
use process/transition
use process/types.{
  BurnProcess, Cancel, Close, Draft, Execute, MintProcess, MintRedeemer, ProcessDatum,
  ProcessRedeemer,
}

/// One script provides both the one-shot process-token policy and the state
/// transition validator. Its hash is therefore both the token policy ID and
/// the payment credential of the process address.
validator process_state(seed_ref: OutputReference, token_name: AssetName) {
  mint(redeemer: MintRedeemer, policy_id: PolicyId, tx: Transaction) {
    when redeemer is {
      MintProcess -> {
        // Exactly one asset name and one token can be minted under this policy.
        expect deposit.mints_exactly(tx, policy_id, token_name, 1)

        // Consuming a specific UTxO makes the policy one-shot.
        expect
          list.any(tx.inputs, fn(input) { input.output_reference == seed_ref })

        // The unique token must initialize exactly one state output controlled by
        // this same script, with a well-formed initial inline datum.
        expect [initial_output] =
          list.filter(
            tx.outputs,
            fn(output) {
              assets.quantity_of(output.value, policy_id, token_name) == 1
            },
          )
        expect initial_output.address.payment_credential == Script(policy_id)
        // A smaller deposit could block a later step, a larger one locks money
        // for nothing, so exactly one amount is accepted.
        expect initial_output.value == deposit.state_value(policy_id, token_name)
        expect InlineDatum(raw_initial_datum) = initial_output.datum
        expect initial: ProcessDatum = raw_initial_datum

        and {
          initial.state == Draft,
          initial.step == 0,
          bytearray.length(initial.instance_id) == 32,
          bytearray.length(initial.model_hash) == 32,
          initial.latest_evidence_hash == "",
          deposit.valid_role_keys(
            [
              initial.applicant,
              initial.reviewer,
              initial.manager,
              initial.archivist,
            ],
          ),
          // The refund goes to this key, so its owner must agree to it.
          list.has(tx.extra_signatories, initial.depositor),
          // Cancelling needs both of them. With one key, one person could cancel.
          initial.depositor != initial.manager,
        }
      }
      // The token only ever lives in the state output, so burning it also runs
      // the spend handler below, which demands the refund.
      BurnProcess -> deposit.mints_exactly(tx, policy_id, token_name, -1)
    }
  }

  spend(
    datum: Option<ProcessDatum>,
    redeemer: ProcessRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(current) = datum
    expect current.step >= 0
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    let own_address = own_input.output.address
    expect Script(policy_id) = own_address.payment_credential

    // Authenticate the input before trusting any datum fields.
    expect assets.quantity_of(own_input.output.value, policy_id, token_name) == 1

    when redeemer is {
      Close ->
        transition.is_end_state(current.state) && deposit.closes_process(
          tx,
          policy_id,
          token_name,
          current.depositor,
        )
      Cancel ->
        !transition.is_end_state(current.state) && list.has(
          tx.extra_signatories,
          current.manager,
        ) && deposit.closes_process(
          tx,
          policy_id,
          token_name,
          current.depositor,
        )
      Execute { task, evidence_hash } -> {
        // A transition may not mint or burn its identity token.
        expect assets.quantity_of(tx.mint, policy_id, token_name) == 0
        expect Some(expected_state) = transition.next_state(current.state, task)
        expect
          list.all(
            transition.required_signers(task, current),
            fn(signer) { list.has(tx.extra_signatories, signer) },
          )
        expect
          if transition.requires_evidence(task) {
            bytearray.length(evidence_hash) == 32
          } else {
            evidence_hash == ""
          }

        // Find the continuing state by the authenticated token, never by index.
        // Exactly one matching output prevents state duplication.
        expect [continuing_output] =
          list.filter(
            tx.outputs,
            fn(output) {
              output.address == own_address &&
                assets.quantity_of(output.value, policy_id, token_name) == 1
            },
          )
        expect InlineDatum(raw_datum) = continuing_output.datum
        expect next: ProcessDatum = raw_datum

        next.instance_id == current.instance_id &&
          next.model_hash == current.model_hash &&
          next.applicant == current.applicant &&
          next.reviewer == current.reviewer &&
          next.manager == current.manager &&
          next.archivist == current.archivist &&
          next.depositor == current.depositor &&
          next.state == expected_state &&
          next.step == current.step + 1 &&
          next.latest_evidence_hash == evidence_hash &&
          continuing_output.value == own_input.output.value
      }
    }
  }

  else(_) {
    fail
  }
}
