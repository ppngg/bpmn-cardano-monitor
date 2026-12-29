import { Crypto, Ed25519PublicKey, Ed25519PublicKeyHex, Ed25519Signature, HexBlob, deserializeTx, resolvePaymentKeyHash, resolveTxHash } from "@meshsdk/core-cst";
import type { UTxO } from "@meshsdk/common";
import type { TransitionDefinition } from "../domain/types";
import type { PendingSignature } from "../evidence/coordination";
import { decodeProcessDatum, requiredSigners, STATE_LOVELACE, type ChainProcessDatum } from "./contract";

/** Key hashes the body lists as required signers. */
export function listedSigners(txCbor: string): string[] {
  return (deserializeTx(txCbor).body().requiredSigners()?.toCore() ?? []).map(String);
}

/** Key hashes whose signature over this exact transaction body is valid. */
export async function validSignatures(txCbor: string): Promise<string[]> {
  await Crypto.ready();
  const message = HexBlob(resolveTxHash(txCbor));
  return (deserializeTx(txCbor).witnessSet().vkeys()?.toCore() ?? []).flatMap(([key, signature]) => {
    const publicKey = Ed25519PublicKey.fromHex(Ed25519PublicKeyHex(key));
    return publicKey.verify(Ed25519Signature.fromHex(signature), message) ? [String(publicKey.hash().hex())] : [];
  });
}

/**
 * What the second signer must know before signing: does this transaction do exactly the task it
 * claims, on the process's current state, with the evidence that is shown? The server that kept
 * it is not trusted. Returns a list of problems (empty = safe to sign).
 */
export async function pendingProblems(input: {
  pending: PendingSignature;
  /** The task, or "cancel" for ending the process early. */
  transition: TransitionDefinition | "cancel";
  current: ChainProcessDatum;
  stateUtxo: UTxO;
  tokenUnit: string;
  /** Wallet of the person about to sign; the transaction must not spend from it. */
  ownUtxos: UTxO[];
}): Promise<string[]> {
  const { pending, transition, current, stateUtxo, tokenUnit, ownUtxos } = input;
  const problems: string[] = [];
  if (resolveTxHash(pending.txCbor) !== pending.txHash) problems.push("The stored transaction does not have the stated hash.");
  const body = deserializeTx(pending.txCbor).body();
  const spent = new Set(body.inputs().values().map((input) => `${input.transactionId()}#${input.index()}`));
  const spends = (utxo: UTxO) => spent.has(`${utxo.input.txHash}#${utxo.input.outputIndex}`);
  if (!spends(stateUtxo)) problems.push("It does not start from the current state of the process.");
  if (ownUtxos.some(spends)) problems.push("It would spend funds from your own wallet.");
  // Collateral is lost if the script fails, so the first signer must put up their own.
  const pledged = new Set((body.collateral()?.values() ?? []).map((input) => `${input.transactionId()}#${input.index()}`));
  if (ownUtxos.some((utxo) => pledged.has(`${utxo.input.txHash}#${utxo.input.outputIndex}`))) problems.push("It would use collateral from your own wallet.");

  const expected = transition === "cancel" ? [current.depositor!, current.roles.manager] : requiredSigners(current, transition);
  const listed = listedSigners(pending.txCbor);
  if (expected.some((key) => !listed.includes(key))) problems.push("It does not list every required signer.");
  if (!(await validSignatures(pending.txCbor)).includes(pending.firstSigner) || !expected.includes(pending.firstSigner)) {
    problems.push("The first signature is missing or invalid.");
  }

  if (transition === "cancel") {
    if (body.mint()?.get(tokenUnit as never) !== -1n) problems.push("It does not burn the process token.");
    const refunds = body.outputs().some((item) => {
      try { return resolvePaymentKeyHash(item.address().toBech32()) === current.depositor && item.amount().coin() >= BigInt(STATE_LOVELACE); } catch { return false; }
    });
    if (!refunds) problems.push("It does not return the 3 ADA deposit to the account that paid it.");
    return problems;
  }

  const output = body.outputs().find((item) => item.amount().multiasset()?.get(tokenUnit as never) === 1n);
  const datumCbor = output?.datum()?.asInlineData()?.toCbor();
  if (!datumCbor) { problems.push("It has no new process state."); return problems; }
  const next = decodeProcessDatum(datumCbor);
  const wanted: ChainProcessDatum = { ...current, state: transition.to, step: current.step + 1, latestEvidenceHash: pending.evidenceManifestHash ?? "" };
  if (JSON.stringify(next) !== JSON.stringify(wanted)) problems.push("Its new process state is not the one this task leads to.");
  return problems;
}
