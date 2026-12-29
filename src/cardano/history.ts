import type { UTxO } from "@meshsdk/common";
import { CANCEL, isEndState, transitionsOf } from "../domain/process";
import type { Actor, EvidenceManifest, ExecutionRecord, ProcessInstance } from "../domain/types";
import { PROCESS_MODEL_ID } from "../domain/process";
import { decodeProcessDatum, type ChainProcessDatum } from "./contract";
import { koiosTxOutputToMesh, type KoiosTxInfo, type KoiosTxOutput } from "./koios";

export interface ChainHistory {
  instance: ProcessInstance;
  datum: ChainProcessDatum;
  records: ExecutionRecord[];
  warnings: string[];
}

interface StateStep {
  tx: KoiosTxInfo;
  output: KoiosTxOutput;
  datum: ChainProcessDatum;
}

function holdsToken(output: KoiosTxOutput, policyId: string, assetNameHex: string): boolean {
  return (output.asset_list ?? []).some((asset) =>
    asset.policy_id === policyId && asset.asset_name === assetNameHex && String(asset.quantity) === "1");
}

function blockTimeIso(tx: KoiosTxInfo): string {
  const seconds = tx.block_time ?? tx.tx_timestamp;
  return seconds ? new Date(seconds * 1000).toISOString() : new Date(0).toISOString();
}

function sameRoles(a: ChainProcessDatum, b: ChainProcessDatum): boolean {
  return a.roles.applicant === b.roles.applicant && a.roles.reviewer === b.roles.reviewer
    && a.roles.manager === b.roles.manager && a.roles.archivist === b.roles.archivist;
}

const actorKey = (datum: ChainProcessDatum, role: Actor) =>
  (role === "depositor" ? datum.depositor ?? undefined : datum.roles[role]);

/**
 * Rebuilds the execution history of one process from the transactions that moved its
 * thread token. Each transaction leaves exactly one token-bearing output whose inline
 * datum is the process state after that step; consecutive datums give the transition. The one
 * exception is closing or cancelling: that transaction burns the token, so it spends the last state
 * and leaves no output holding it. The validator allows closing only in an end state and cancelling
 * only before one, so the state tells which of the two it was.
 * The validator is the authority, so anything odd here is reported, not repaired.
 */
export function rebuildHistory(
  txs: KoiosTxInfo[],
  policyId: string,
  assetNameHex: string,
  lookupEvidence: (manifestHash: string) => EvidenceManifest | null = () => null, // sync hook; the gateway fills manifests from an EvidenceStore afterwards
): ChainHistory {
  const warnings: string[] = [];
  const steps: StateStep[] = [];
  const withoutToken: KoiosTxInfo[] = [];

  for (const tx of txs) {
    if (tx.block_height == null) continue; // not yet in a block; ignore until confirmed
    const outputs = (tx.outputs ?? []).filter((output) => holdsToken(output, policyId, assetNameHex));
    if (!outputs.length) { withoutToken.push(tx); continue; }
    if (outputs.length !== 1) {
      warnings.push(`Transaction ${tx.tx_hash.slice(0, 12)}… has ${outputs.length} outputs holding the process token; skipped.`);
      continue;
    }
    const bytes = outputs[0].inline_datum?.bytes;
    if (!bytes) {
      warnings.push(`Transaction ${tx.tx_hash.slice(0, 12)}… has no inline process datum; skipped.`);
      continue;
    }
    try {
      steps.push({ tx, output: outputs[0], datum: decodeProcessDatum(bytes) });
    } catch (error) {
      warnings.push(`Transaction ${tx.tx_hash.slice(0, 12)}…: ${error instanceof Error ? error.message : "undecodable datum"}`);
    }
  }

  steps.sort((a, b) => a.datum.step - b.datum.step || (a.tx.block_height ?? 0) - (b.tx.block_height ?? 0));
  if (!steps.length) {
    throw new Error(`No confirmed transaction carrying this process token was found on Preview.${warnings.length ? ` ${warnings.join(" ")}` : ""}`);
  }
  if (steps[0].datum.step !== 0) warnings.push(`The earliest state found is step ${steps[0].datum.step}, not the creation step 0.`);

  const records: ExecutionRecord[] = [];
  steps.forEach((current, index) => {
    const previous = index > 0 ? steps[index - 1] : null;
    const at = blockTimeIso(current.tx);
    const evidenceHash = current.datum.latestEvidenceHash || null;
    if (previous) {
      if (current.datum.step === previous.datum.step) warnings.push(`Two transactions claim step ${current.datum.step}; this can mean a rollback or provider lag.`);
      else if (current.datum.step !== previous.datum.step + 1) warnings.push(`Steps ${previous.datum.step + 1}–${current.datum.step - 1} are missing from the provider response.`);
      if (current.datum.instanceId !== previous.datum.instanceId || !sameRoles(current.datum, previous.datum)
        || current.datum.depositor !== previous.datum.depositor) {
        warnings.push(`Step ${current.datum.step} changed the instance id, role keys or depositor, which the validator should forbid.`);
      }
    }
    const transition = previous
      ? transitionsOf(current.datum.contractVersion).find((item) => item.from === previous.datum.state && item.to === current.datum.state)
      : undefined;
    if (previous && !transition) {
      warnings.push(`Step ${current.datum.step} moves ${previous.datum.state} → ${current.datum.state}, which is not in the process model.`);
    }
    // The first contract version did not record who paid the deposit; there the applicant creates.
    const role: Actor = transition?.role ?? (current.datum.depositor ? "depositor" : "applicant");
    records.push({
      txHash: current.tx.tx_hash,
      instanceId: current.datum.instanceId,
      step: current.datum.step,
      taskId: transition?.taskId ?? "create_process",
      taskLabel: previous ? transition?.label ?? "Unrecognised transition" : "Create process",
      fromState: previous?.datum.state ?? null,
      toState: current.datum.state,
      role,
      evidenceManifestHash: evidenceHash,
      evidenceManifest: evidenceHash ? lookupEvidence(evidenceHash) : null,
      submittedAt: at,
      confirmedAt: at,
      status: "confirmed",
      actorKeyHash: actorKey(current.datum, role),
      signers: transition?.signers ?? [role],
      blockHeight: current.tx.block_height ?? null,
    });
  });

  const latest = steps[steps.length - 1];
  const closing = withoutToken.find((tx) => (tx.inputs ?? []).some((input) =>
    input.tx_hash === latest.tx.tx_hash && input.tx_index === latest.output.tx_index));
  for (const tx of withoutToken) {
    if (tx !== closing) warnings.push(`Transaction ${tx.tx_hash.slice(0, 12)}… has no output holding the process token and does not spend its last state; skipped.`);
  }
  if (closing) {
    const at = blockTimeIso(closing);
    const cancelled = !isEndState(latest.datum.state);
    records.push({
      txHash: closing.tx_hash, instanceId: latest.datum.instanceId, step: latest.datum.step + 1,
      taskId: cancelled ? CANCEL.taskId : "close_process", taskLabel: cancelled ? CANCEL.label : "Close process", fromState: latest.datum.state, toState: latest.datum.state,
      role: "depositor", evidenceManifestHash: null, evidenceManifest: null, submittedAt: at, confirmedAt: at, status: "confirmed",
      actorKeyHash: latest.datum.depositor ?? undefined, signers: cancelled ? [...CANCEL.signers] : ["depositor"], blockHeight: closing.block_height ?? null,
    });
  }
  return {
    datum: latest.datum,
    records,
    warnings,
    instance: {
      instanceId: latest.datum.instanceId,
      modelId: PROCESS_MODEL_ID,
      modelHash: latest.datum.modelHash,
      currentState: latest.datum.state,
      step: latest.datum.step,
      latestEvidenceHash: latest.datum.latestEvidenceHash || null,
      latestTxHash: closing?.tx_hash ?? latest.tx.tx_hash,
      closedTxHash: closing?.tx_hash ?? null,
    },
  };
}

/** The creation transaction: the one whose token output carries step 0. */
export function findCreationTx(txs: KoiosTxInfo[], policyId: string, assetNameHex: string): KoiosTxInfo | undefined {
  return txs.find((tx) => (tx.outputs ?? []).some((output) => {
    if (!holdsToken(output, policyId, assetNameHex) || !output.inline_datum?.bytes) return false;
    try { return decodeProcessDatum(output.inline_datum.bytes).step === 0; } catch { return false; }
  }));
}

/**
 * The validator is parameterised by the seed UTxO the creation transaction consumed.
 * Trying each input of that transaction and keeping the one whose derived policy id
 * matches recovers the script from the chain alone.
 */
export function recoverSeed(
  creationTx: KoiosTxInfo,
  policyId: string,
  derivePolicyId: (seed: UTxO) => string,
): UTxO {
  for (const input of creationTx.inputs ?? []) {
    const seed = koiosTxOutputToMesh(input);
    if (derivePolicyId(seed) === policyId) return seed;
  }
  throw new Error("None of the creation transaction's inputs re-derives this process policy id.");
}
