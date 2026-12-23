/**
 * Runs process instances of any compiled BPMN model on the generic validator
 * (onchain/validators/generic_process.ak) with CIP-30 wallets on Cardano Preview.
 *
 * Kept apart from CardanoGateway (src/chain/cardano.ts), which drives the fixed `process_state`
 * validator of the main DApp. Nothing is stored locally except a pointer to the instance
 * (model id, seed UTxO, policy ID); state and history are read back from the chain.
 */
import type { UTxO } from "@meshsdk/common";
import { resolveTxHash } from "@meshsdk/core-cst";
import { MeshTxBuilder } from "@meshsdk/transaction";
import {
  buildExecuteTaskRedeemer, buildGenericDatum, buildStartProcessRedeemer, decodeGenericDatum,
  deriveGenericContract, genericSigner, initialGenericDatum, nextGenericDatum,
  type CompiledModel, type GenericDatum,
} from "../cardano/generic-contract";
import type { BuilderFetcher, ChainReader } from "../cardano/network";
import type { KoiosTxOutput } from "../cardano/koios";
import type { SigningWallet } from "../cardano/wallet";
import { failureReason, summarizeTx } from "../chain/cardano";

/** Lovelace locked with the thread token in the state UTxO (same as the main DApp). */
export const STATE_LOVELACE = "3000000";
/** Script budget for the wrong-wallet attempt, which is built without an evaluator so the node decides. */
export const FIXED_BUDGET = { mem: 1_000_000, steps: 400_000_000 };

export interface ModelEntry extends CompiledModel {
  label?: string;
  modelFile?: string;
  terminalStates?: string[];
  transitions: Array<CompiledModel["transitions"][number] & { label?: string }>;
}

export interface Connection {
  wallet: SigningWallet;
  address: string;
  paymentKeyHash: string;
}

export interface InstancePointer {
  modelId: string;
  seed: { txHash: string; outputIndex: number };
  policyId: string;
}

export interface InstanceView {
  pointer: InstancePointer;
  scriptAddress: string;
  stateUtxo: UTxO;
  datum: GenericDatum;
}

export interface PreparedTx {
  kind: "create" | "task" | "wrong-wallet";
  label: string;
  taskId: string | null;
  fromState: string | null;
  toState: string;
  step: number;
  signer: string;
  evidenceHash: string | null;
  unsignedTx: string;
  txHash: string;
  feeLovelace: string;
  sizeBytes: number;
  scripts: Array<{ purpose: string; index: number; mem: string; steps: string }>;
  pointer: InstancePointer;
}

export interface HistoryRow {
  txHash: string;
  blockTime: number | null;
  step: number;
  state: string;
  evidenceHash: string;
  /** Required signers of the transaction are not in Koios tx_info; the verifier reads them from the CBOR. */
}

export interface WrongWalletResult {
  policyId: string;
  state: string;
  step: number;
  taskId: string;
  requiredRole: string;
  roleKey: string;
  connectedKey: string;
  bodyHash: string;
  evaluator: string;
  evaluatorRaw?: string;
  node: string;
  nodeRaw?: string;
  outcome: string;
  acceptedTxHash?: string;
  attemptedAt: string;
}

const errorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : typeof error === "object" ? JSON.stringify(error) : String(error)).replace(/\s+/g, " ").slice(0, 1500);

export function randomDigest(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const sameInput = (a: UTxO, b: UTxO) => a.input.txHash === b.input.txHash && a.input.outputIndex === b.input.outputIndex;
const without = (utxos: UTxO[], drop: UTxO[]) => utxos.filter((utxo) => !drop.some((item) => sameInput(item, utxo)));
const holdsUnit = (output: KoiosTxOutput, unit: string) =>
  (output.asset_list ?? []).some((asset) => `${asset.policy_id}${asset.asset_name ?? ""}` === unit);

export class GenericRunner {
  constructor(
    private readonly chain: { reader: ChainReader; fetcher: BuilderFetcher },
    private readonly connection: Connection,
  ) {}

  private builder(evaluate = true) {
    return new MeshTxBuilder({ fetcher: this.chain.fetcher, evaluator: evaluate ? this.chain.reader : null, network: "preview" });
  }

  private async walletFunds() {
    const collateral = await this.connection.wallet.getCollateral();
    if (!collateral.length) throw new Error("Set an ADA-only collateral UTxO in this wallet account first (Eternl: Settings > Collateral).");
    const utxos = without(await this.connection.wallet.getUtxos(), collateral);
    if (!utxos.length) throw new Error("This wallet account needs a funded UTxO besides its collateral.");
    this.chain.fetcher.remember([...utxos, ...collateral]);
    return { collateral: collateral[0], utxos };
  }

  /** Builds and evaluates the transaction that mints the thread token and starts an instance. */
  async prepareCreate(model: ModelEntry, participants: string[]): Promise<PreparedTx> {
    for (const key of participants) if (!/^[0-9a-f]{56}$/.test(key)) throw new Error(`"${key}" is not a 28-byte payment key hash.`);
    const { collateral, utxos } = await this.walletFunds();
    const seed = utxos[0];
    const contract = deriveGenericContract(model, seed.input);
    const datum = initialGenericDatum(model, randomDigest(), participants);
    const unsignedTx = await this.builder()
      .mintPlutusScriptV3()
      .mint("1", contract.policyId, contract.tokenUnit.slice(56))
      .mintingScript(contract.script.code)
      .mintRedeemerValue(buildStartProcessRedeemer())
      .txIn(seed.input.txHash, seed.input.outputIndex, seed.output.amount, seed.output.address)
      .txOut(contract.scriptAddress, [{ unit: "lovelace", quantity: STATE_LOVELACE }, { unit: contract.tokenUnit, quantity: "1" }])
      .txOutInlineDatumValue(buildGenericDatum(datum))
      .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
      .changeAddress(this.connection.address)
      .selectUtxosFrom(without(utxos, [seed]))
      .complete();
    return {
      kind: "create", label: "Start process", taskId: null, fromState: null, toState: datum.state, step: 0,
      signer: this.connection.paymentKeyHash, evidenceHash: null, unsignedTx, ...summarizeTx(unsignedTx),
      pointer: { modelId: model.modelId, seed: { ...seed.input }, policyId: contract.policyId },
    };
  }

  /** Finds an instance from its policy ID alone: re-derives the script from each input of the minting transaction. */
  async locate(model: ModelEntry, policyId: string): Promise<InstancePointer> {
    const probe = deriveGenericContract(model, { txHash: "00".repeat(32), outputIndex: 0 });
    const assetName = probe.tokenUnit.slice(56);
    const txs = await this.chain.reader.fetchAssetTxs(policyId, assetName);
    if (!txs.length) throw new Error("Koios knows no transaction for this policy ID yet.");
    const infos = await this.chain.reader.fetchTxInfo(txs.map((tx) => tx.tx_hash));
    for (const info of infos) {
      for (const input of info.inputs ?? []) {
        const seed = { txHash: input.tx_hash, outputIndex: input.tx_index };
        if (deriveGenericContract(model, seed).policyId === policyId) return { modelId: model.modelId, seed, policyId };
      }
    }
    throw new Error(`No input of this policy's transactions re-derives it with model ${model.modelId}. Wrong model?`);
  }

  /** Current state UTxO and datum, or null once the token is no longer at the script (should not happen). */
  async read(model: ModelEntry, pointer: InstancePointer): Promise<InstanceView | null> {
    const contract = deriveGenericContract(model, pointer.seed);
    if (contract.policyId !== pointer.policyId) throw new Error("The stored instance does not belong to this model.");
    const utxos = await this.chain.reader.fetchAddressUTxOs(contract.scriptAddress, contract.tokenUnit);
    if (utxos.length > 1) throw new Error("More than one UTxO holds the thread token; refusing to guess.");
    const stateUtxo = utxos[0];
    if (!stateUtxo?.output.plutusData) return null;
    return { pointer, scriptAddress: contract.scriptAddress, stateUtxo, datum: decodeGenericDatum(stateUtxo.output.plutusData) };
  }

  /** Every confirmed state of the instance, oldest first, from Koios asset_txs + tx_info. */
  async history(model: ModelEntry, pointer: InstancePointer): Promise<HistoryRow[]> {
    const contract = deriveGenericContract(model, pointer.seed);
    const txs = await this.chain.reader.fetchAssetTxs(pointer.policyId, contract.tokenUnit.slice(56));
    const infos = txs.length ? await this.chain.reader.fetchTxInfo(txs.map((tx) => tx.tx_hash)) : [];
    const rows: HistoryRow[] = [];
    for (const info of infos) {
      const output = (info.outputs ?? []).find((item) => holdsUnit(item, contract.tokenUnit) && item.inline_datum?.bytes);
      if (!output?.inline_datum?.bytes) continue;
      try {
        const datum = decodeGenericDatum(output.inline_datum.bytes);
        rows.push({ txHash: info.tx_hash, blockTime: info.block_time ?? info.tx_timestamp ?? null, step: datum.step, state: datum.state, evidenceHash: datum.latestEvidenceHash });
      } catch { /* not a state output */ }
    }
    return rows.sort((a, b) => a.step - b.step);
  }

  /** The task's spending transaction, built and evaluated. Only the participant named for the task's role can sign it. */
  async prepareTask(model: ModelEntry, view: InstanceView, taskId: string, evidenceHash: string): Promise<PreparedTx> {
    const transition = model.transitions.find((t) => t.taskId === taskId && t.from === view.datum.state);
    if (!transition) throw new Error(`Task ${taskId} cannot run in state ${view.datum.state}.`);
    const signer = genericSigner(model, view.datum, taskId)!;
    if (signer !== this.connection.paymentKeyHash) throw new Error(`Task "${transition.label ?? taskId}" must be signed by the ${transition.role} account.`);
    const next = nextGenericDatum(model, view.datum, taskId, evidenceHash);
    const unsignedTx = await this.spend(model, view, next, taskId, evidenceHash, signer, true);
    return {
      kind: "task", label: transition.label ?? taskId, taskId, fromState: view.datum.state, toState: next.state, step: next.step,
      signer, evidenceHash: evidenceHash || null, unsignedTx, ...summarizeTx(unsignedTx), pointer: view.pointer,
    };
  }

  private async spend(model: ModelEntry, view: InstanceView, next: GenericDatum, taskId: string, evidenceHash: string, signer: string, evaluate: boolean) {
    const { collateral, utxos } = await this.walletFunds();
    const state = view.stateUtxo;
    this.chain.fetcher.remember([state]);
    const builder = this.builder(evaluate).spendingPlutusScriptV3()
      .txIn(state.input.txHash, state.input.outputIndex, state.output.amount, state.output.address)
      .txInInlineDatumPresent();
    if (evaluate) builder.txInRedeemerValue(buildExecuteTaskRedeemer(taskId, evidenceHash));
    else builder.txInRedeemerValue(buildExecuteTaskRedeemer(taskId, evidenceHash), "Mesh", FIXED_BUDGET);
    const script = deriveGenericContract(model, view.pointer.seed).script.code;
    return builder
      .txInScript(script)
      .txOut(view.scriptAddress, state.output.amount)
      .txOutInlineDatumValue(buildGenericDatum(next))
      .requiredSignerHash(signer)
      .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
      .changeAddress(this.connection.address)
      .selectUtxosFrom(utxos)
      .complete();
  }

  /**
   * Separation-of-duties negative test: the connected wallet, which is NOT the role's participant,
   * lists itself as signer and signs the task. Built with a fixed budget and no evaluator, evaluated
   * once through Koios/Ogmios for the record, then sent straight to the node through Koios. The
   * validator must fail (phase 2), so the node refuses the transaction and no collateral is taken.
   */
  async attemptWrongWallet(model: ModelEntry, view: InstanceView, taskId: string): Promise<WrongWalletResult> {
    const transition = model.transitions.find((t) => t.taskId === taskId && t.from === view.datum.state);
    if (!transition) throw new Error(`Task ${taskId} cannot run in state ${view.datum.state}.`);
    const roleKey = genericSigner(model, view.datum, taskId)!;
    const connectedKey = this.connection.paymentKeyHash;
    if (roleKey === connectedKey) throw new Error(`This account IS the ${transition.role}, so the step would be legitimate. Switch to another account for the negative test.`);
    const evidenceHash = transition.evidenceRequired ? randomDigest() : "";
    const next = nextGenericDatum(model, view.datum, taskId, evidenceHash);
    const unsignedTx = await this.spend(model, view, next, taskId, evidenceHash, connectedKey, false);
    const result: WrongWalletResult = {
      policyId: view.pointer.policyId, state: view.datum.state, step: view.datum.step, taskId, requiredRole: transition.role,
      roleKey, connectedKey, bodyHash: resolveTxHash(unsignedTx), evaluator: "accepted", node: "accepted", outcome: "MISSED",
      attemptedAt: new Date().toISOString(),
    };
    try { await this.chain.reader.evaluateTx(unsignedTx, [], []); } catch (error) {
      result.evaluatorRaw = errorMessage(error);
      result.evaluator = `rejected: ${failureReason(result.evaluatorRaw)}`;
    }
    let signed: string | null = null;
    try { signed = await this.connection.wallet.signTx(unsignedTx, true, true); } catch (error) {
      result.nodeRaw = errorMessage(error);
      result.node = `not sent: the wallet did not sign (${failureReason(result.nodeRaw)})`;
      result.outcome = "Wallet refused to sign";
    }
    if (signed) {
      try { result.acceptedTxHash = await this.chain.reader.submitTx(signed); } catch (error) {
        result.nodeRaw = errorMessage(error);
        result.node = `rejected: ${failureReason(result.nodeRaw)}`;
        result.outcome = /MissingVKeyWitnesses/.test(result.nodeRaw) ? "Rejected by ledger (phase 1)" : "Rejected by validator (phase 2)";
      }
    }
    return result;
  }

  /** Signs with the connected wallet, submits through it and waits for the first confirmation. */
  async signAndSubmit(prepared: PreparedTx, onSubmitted?: (txHash: string) => void): Promise<string> {
    const signed = await this.connection.wallet.signTx(prepared.unsignedTx, true, true);
    const txHash = await this.connection.wallet.submitTx(signed);
    onSubmitted?.(txHash);
    await this.chain.reader.waitForConfirmation(txHash);
    return txHash;
  }
}
