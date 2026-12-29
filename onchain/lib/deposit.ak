use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/primitive/bytearray
use cardano/address.{VerificationKey as KeyCredential}
use cardano/assets.{AssetName, PolicyId, Value}
use cardano/transaction.{Transaction}

/// Every process locks exactly this much. It covers the ledger's minimum ADA
/// of the largest state output (about 2.2 ADA) with a margin; more would only
/// lock more of the creator's money.
pub const deposit_lovelace: Int = 3_000_000

/// What a state output holds: the deposit and the token, nothing else.
pub fn state_value(policy_id: PolicyId, token_name: AssetName) -> Value {
  assets.from_lovelace(deposit_lovelace)
    |> assets.add(policy_id, token_name, 1)
}

/// The transaction changes the supply of this policy by exactly `amount` of
/// `token_name` and touches no other asset name.
pub fn mints_exactly(
  tx: Transaction,
  policy_id: PolicyId,
  token_name: AssetName,
  amount: Int,
) -> Bool {
  dict.to_pairs(assets.tokens(tx.mint, policy_id)) == [Pair(token_name, amount)]
}

/// Role keys are 28-byte key hashes and all different. If two roles shared a
/// key, one signature could count for both.
pub fn valid_role_keys(keys: List<VerificationKeyHash>) -> Bool {
  list.all(keys, fn(key) { bytearray.length(key) == 28 }) && list.length(
    list.unique(keys),
  ) == list.length(keys)
}

/// Closing burns the token AND returns the deposit in the same transaction,
/// signed by the depositor. The signature also covers the case where the
/// depositor closes several processes at once.
pub fn closes_process(
  tx: Transaction,
  policy_id: PolicyId,
  token_name: AssetName,
  depositor: VerificationKeyHash,
) -> Bool {
  and {
    mints_exactly(tx, policy_id, token_name, -1),
    list.has(tx.extra_signatories, depositor),
    list.any(
      tx.outputs,
      fn(output) {
        output.address.payment_credential == KeyCredential(depositor) && assets.lovelace_of(
          output.value,
        ) >= deposit_lovelace
      },
    ),
  }
}
