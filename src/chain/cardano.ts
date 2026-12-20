import type { UTxO } from "@meshsdk/common";
import { MeshTxBuilder } from "@meshsdk/transaction";
import type { EvidenceCommitment, ProcessGateway } from "./gateway";
import { deserializeTx, resolvePaymentKeyHash, resolveTxHash } from "@meshsdk/core-cst";
import type { ExecuteTaskCommand, ExecutionRecord, ProcessInstance, ProcessState, Role, RoleAssignments } from "../domain/types";
import { PROCESS_MODEL_HASH, getTransition } from "../domain/process";
import { canonicalizeManifest, createEvidenceManifest, sha256 } from "../evidence/hash";
import { getManifest, HttpEvidenceStore, type EvidenceStore } from "../evidence/store";
import type { ConnectedWallet } from "../cardano/wallet";
import { previewNetwork, type ChainNetwork } from "../cardano/network";
import { findCreationTx, rebuildHistory, recoverSeed, type ChainHistory } from "../cardano/history";
import {
  buildExecuteRedeemer,
  buildMintRedeemer,
  buildProcessDatum,
  decodeProcessDatum,
  deriveProcessContract,
  PROCESS_TOKEN_NAME_HEX,
  roleCredential,
  selectStateUtxo,
  stateAssets,
  type ChainProcessDatum,
  type RoleCredentials,
} from "../cardano/contract";

/** Only a pointer to the process is kept locally; state and history come from the chain. */
const CARDANO_PROCESS_KEY = "bpmn-cardano-monitor.cardano.process";
const LEGACY_KEYS = [
  "bpmn-cardano-monitor.cardano.instance",
  "bpmn-cardano-monitor.cardano.history",
  "bpmn-cardano-monitor.cardano.config",
];
const SNAPSHOT_TTL_MS = 5_000;

interface ProcessPointer {
  policyId: string;
}

interface ChainSnapshot extends ChainHistory {
  seed: UTxO;
  contract: ReturnType<typeof deriveProcessContract>;
}

/** Accepts a 56-hex payment key hash or a bech32 address and returns the key hash. */
export function parseRoleKey(value: string): string {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{56}$/.test(trimmed)) return trimmed.toLowerCase();
  if (trimmed.startsWith("addr_test1")) return resolvePaymentKeyHash(trimmed);
  if (trimmed.startsWith("addr1")) throw new Error("That is a Mainnet address; use a testnet (addr_test1…) address.");
  throw new Error(`"${trimmed.slice(0, 20)}" is neither a testnet address nor a 56-character key hash.`);
}


function randomDigest(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readJson<T>(key: string): T | null {
  const stored = localStorage.getItem(key);
  return stored ? (JSON.parse(stored) as T) : null;
}

function withoutInput(utxos: UTxO[], selected: UTxO): UTxO[] {
  return utxos.filter(
    (utxo) => utxo.input.txHash !== selected.input.txHash || utxo.input.outputIndex !== selected.input.outputIndex,
  );
}

function withoutCollateral(utxos: UTxO[], collateral: UTxO[]): UTxO[] {
  return utxos.filter((utxo) => !collateral.some((item) =>
    item.input.txHash === utxo.input.txHash && item.input.outputIndex === utxo.input.outputIndex));
}

/** Fixed script budget for the negative test; the node, not the builder, runs the validator. */
const FIXED_BUDGET = { mem: 7_000_000, steps: 3_000_000_000 };

export type WrongWalletVariant = "own-signer" | "role-signer";

export interface WrongWalletResult {
  id: "W1" | "W2";
  variant: WrongWalletVariant;
  network: string;
  processId: string;
  state: ProcessState;
  step: number;
  task: string;
  requiredRole: string;
  roleKey: string;
  connectedKey: string;
  listedSigner: string;
  bodyHash: string;
  evaluator: string;
  evaluatorRaw?: string;
  node: string;
  nodeRaw?: string;
  outcome: "Rejected by validator (phase 2)" | "Rejected by ledger (phase 1)" | "Wallet refused to sign" | "MISSED";
  acceptedTxHash?: string;
  attemptedAt: string;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : typeof error === "object" ? JSON.stringify(error) : String(error)).replace(/\s+/g, " ").slice(0, 1500);

/** The ledger or evaluator failure in a few words. */
export function failureReason(text: string): string {
  if (/MissingVKeyWitnesses/.test(text)) return "MissingVKeyWitnessesUTXOW: a required signer did not sign (phase 1)";
  if (/ValidationTagMismatch/.test(text)) return "ValidationTagMismatch (IsValid True): the PlutusV3 validator failed (phase 2)";
  if (/EvaluationFailure|ScriptFailures|script failed|Error evaluated|3010|3012/i.test(text)) return "script evaluation failed (validator returned false)";
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

const REDEEMER_TAGS = ["spend", "mint", "cert", "reward", "vote", "propose", "guard"];

/**
 * A transaction that has been built and evaluated (dry run) but not signed or submitted.
 * Signing does not change the body, so `txHash` is the hash it will have on-chain.
 */
export interface PreparedTransaction {
  kind: "create_process" | "execute_task";
  label: string;
  fromState: ProcessState | null;
  toState: ProcessState;
  unsignedTx: string;
  txHash: string;
  feeLovelace: string;
  sizeBytes: number;
  scripts: Array<{ purpose: string; index: number; mem: string; steps: string }>;
  evidenceManifestHash: string | null;
  builtAt: string;
}

interface PendingSubmission {
  /** Runs after the user chose to sign, before the wallet is asked (evidence upload). */
  beforeSign?: () => Promise<void>;
  /** Runs as soon as the node accepted the transaction, before confirmation (save what must survive a timeout). */
  afterSubmit?: (txHash: string) => void;
  afterConfirm: (txHash: string) => Promise<ProcessInstance | ExecutionRecord>;
}

/** Reads fee, size and per-script execution budgets from an unsigned transaction. */
export function summarizeTx(unsignedTx: string) {
  const tx = deserializeTx(unsignedTx);
  return {
    txHash: resolveTxHash(unsignedTx),
    feeLovelace: tx.body().fee().toString(),
    sizeBytes: unsignedTx.length / 2,
    scripts: (tx.witnessSet().redeemers()?.values() ?? []).map((redeemer) => ({
      purpose: REDEEMER_TAGS[redeemer.tag()] ?? String(redeemer.tag()),
      index: Number(redeemer.index()),
      mem: redeemer.exUnits().mem().toString(),
      steps: redeemer.exUnits().steps().toString(),
    })),
  };
}

export class CardanoGateway implements ProcessGateway {
  private readonly pending = new Map<string, PendingSubmission>();

  private readonly provider: ChainNetwork["reader"];
  private readonly fetcher: ChainNetwork["fetcher"];
  /** Each network keeps its own tracked process, so switching never mixes Preview and devnet ids. */
  private readonly pointerKey: string;

  constructor(
    private readonly connection: ConnectedWallet,
    private readonly reportStatus: (message: string) => void = () => undefined,
    readonly evidenceStore: EvidenceStore = new HttpEvidenceStore(),
    readonly network: ChainNetwork = previewNetwork(),
  ) {
    this.provider = network.reader;
    this.fetcher = network.fetcher;
    this.pointerKey = network.id === "preview" ? CARDANO_PROCESS_KEY : `${CARDANO_PROCESS_KEY}.${network.id}`;
  }

  /** Fetches each committed manifest from the evidence store and keeps it only if it re-hashes to the on-chain value. */
  private async attachEvidence(records: ExecutionRecord[], warnings: string[]) {
    await Promise.all(records.map(async (record) => {
      if (!record.evidenceManifestHash) return;
      const manifest = await getManifest(this.evidenceStore, record.evidenceManifestHash).catch(() => null);
      if (!manifest) return;
      if (await sha256(canonicalizeManifest(manifest)) !== record.evidenceManifestHash) {
        warnings.push(`The stored manifest for step ${record.step} does not match its on-chain hash; ignored.`);
        return;
      }
      record.evidenceManifest = manifest;
    }));
  }

  private txBuilder() {
    // With a fetcher, fees, min-ADA, collateral and the script-data hash use the network's current
    // protocol parameters and cost models instead of Mesh's built-in defaults. ("preview" only
    // selects testnet addresses; the DevKit devnet is a testnet too.)
    return new MeshTxBuilder({
      fetcher: this.fetcher,
      evaluator: this.provider,
      network: "preview",
    });
  }

  private async submitAndConfirm(unsignedTx: string, onSubmitted?: (txHash: string) => void): Promise<string> {
    this.reportStatus("Awaiting wallet signature…");
    const signedTx = await this.connection.wallet.signTx(unsignedTx, true, true);
    this.reportStatus(`Submitting transaction to ${this.network.label}…`);
    const txHash = await this.connection.wallet.submitTx(signedTx);
    onSubmitted?.(txHash);
    this.reportStatus(`Submitted ${txHash}; waiting for confirmation (${this.network.confirmationHint}).`);
    try {
      await this.provider.waitForConfirmation(txHash);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Submitted ${txHash}, but confirmation could not be observed: ${reason} The transaction may still confirm; press "Refresh from chain" in a minute.`);
    }
    this.reportStatus(`Confirmed ${txHash.slice(0, 12)}… on ${this.network.label}.`);
    return txHash;
  }

  get connectedKeyHash() { return this.connection.paymentKeyHash; }
  get connectedAddress() { return this.connection.address; }

  /** Builds and signs and submits in one go (kept for the ProcessGateway interface). */
  async createProcess(_role: "applicant", assignments: RoleAssignments = {}): Promise<ProcessInstance> {
    return await this.signAndSubmit(await this.prepareCreateProcess(assignments)) as ProcessInstance;
  }

  /** Dry run: builds and evaluates the creation transaction. Nothing is signed, uploaded or submitted. */
  async prepareCreateProcess(assignments: RoleAssignments = {}): Promise<PreparedTransaction> {
    this.reportStatus("Building the process-creation transaction…");
    if (this.pointer()) throw new Error("Stop tracking the current Cardano process before creating another one.");
    const own = this.connection.paymentKeyHash;
    const roleKey = (role: Role) => (assignments[role]?.trim() ? parseRoleKey(assignments[role]!) : own);
    const roles: RoleCredentials = {
      applicant: roleKey("applicant"),
      reviewer: roleKey("reviewer"),
      manager: roleKey("manager"),
      archivist: roleKey("archivist"),
    };
    const collateral = await this.connection.wallet.getCollateral();
    if (!collateral.length) throw new Error("Configure an ADA-only collateral UTxO in the connected wallet.");
    // Minting runs the Plutus policy, so creation needs collateral too. The collateral UTxO is kept
    // out of the seed and coin selection so it is never spent.
    const walletUtxos = withoutCollateral(await this.connection.wallet.getUtxos(), collateral);
    if (!walletUtxos.length) {
      throw new Error(`The connected ${this.network.label} wallet needs a funded UTxO besides its collateral. Fund it with test ADA first.`);
    }
    const seed = walletUtxos[0];
    // Inputs given by reference are looked up through the fetcher; hand it what the wallet already
    // returned so a slow or rate-limited Koios cannot fail the build.
    this.fetcher.remember([...walletUtxos, ...collateral]);
    const contract = deriveProcessContract(seed);
    const datum: ChainProcessDatum = {
      instanceId: randomDigest(),
      modelHash: PROCESS_MODEL_HASH,
      state: "draft",
      step: 0,
      roles,
      latestEvidenceHash: "",
    };

    const unsignedTx = await this.txBuilder()
      .mintPlutusScriptV3()
      .mint("1", contract.policyId, contract.tokenUnit.slice(56))
      .mintingScript(contract.script.code)
      .mintRedeemerValue(buildMintRedeemer())
      .txIn(seed.input.txHash, seed.input.outputIndex, seed.output.amount, seed.output.address)
      .txOut(contract.scriptAddress, stateAssets(contract.tokenUnit))
      .txOutInlineDatumValue(buildProcessDatum(datum))
      .txInCollateral(
        collateral[0].input.txHash,
        collateral[0].input.outputIndex,
        collateral[0].output.amount,
        collateral[0].output.address,
      )
      .changeAddress(this.connection.address)
      .selectUtxosFrom(withoutInput(walletUtxos, seed))
      .complete();

    return this.remember({
      kind: "create_process", label: "Create process", fromState: null, toState: "draft",
      unsignedTx, evidenceManifestHash: null, builtAt: new Date().toISOString(), ...summarizeTx(unsignedTx),
    }, {
      // Track the process as soon as it is submitted, so a slow confirmation never loses it.
      afterSubmit: () => this.trackProcess(contract.policyId),
      afterConfirm: async () => {
        const instance = await this.getInstance({ expectStep: 0 });
        if (!instance) throw new Error(`The creation transaction confirmed but ${this.network.indexLabel} does not index the process yet; refresh shortly.`);
        return instance;
      },
    });
  }

  private remember(prepared: PreparedTransaction, pending: PendingSubmission): PreparedTransaction {
    this.pending.set(prepared.txHash, pending);
    this.reportStatus(`Built and evaluated ${prepared.txHash.slice(0, 12)}… (dry run): not signed, not submitted.`);
    return prepared;
  }

  /** True while a prepared transaction can still be signed (not yet submitted or discarded). */
  isPending(prepared: PreparedTransaction) { return this.pending.has(prepared.txHash); }

  /** Forgets a prepared transaction without signing it. */
  discard(prepared: PreparedTransaction) {
    this.pending.delete(prepared.txHash);
    this.reportStatus("Dry-run transaction discarded; nothing was signed or submitted.");
  }

  /**
   * The only step that reaches the wallet and the chain: uploads evidence (if any), asks the
   * wallet to sign, submits, waits for confirmation and reads the result back from the chain.
   * Fails at submission if the chain moved since the dry run (inputs already spent).
   */
  async signAndSubmit(prepared: PreparedTransaction): Promise<ProcessInstance | ExecutionRecord> {
    const pending = this.pending.get(prepared.txHash);
    if (!pending) throw new Error("This transaction was not prepared in this session, or was already submitted; build it again.");
    if (pending.beforeSign) await pending.beforeSign();
    const txHash = await this.submitAndConfirm(prepared.unsignedTx, (submitted) => {
      this.pending.delete(prepared.txHash);
      pending.afterSubmit?.(submitted);
    });
    return pending.afterConfirm(txHash);
  }

  /**
   * Follow a process given its policy id, or the hash of the transaction that created it
   * (the policy is read from the PROCESS token that transaction minted).
   */
  async trackProcessOrCreationTx(value: string) {
    const trimmed = value.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(trimmed)) {
      const [tx] = await this.provider.fetchTxInfo([trimmed]);
      if (!tx) throw new Error(`${this.network.indexLabel} does not know transaction ${trimmed.slice(0, 12)}… yet. It may still be pending; try again in a minute.`);
      const token = (tx.outputs ?? []).flatMap((output) => output.asset_list ?? [])
        .find((asset) => asset.asset_name.toLowerCase() === PROCESS_TOKEN_NAME_HEX);
      if (!token) throw new Error("That transaction did not create a process (no PROCESS token in its outputs).");
      this.trackProcess(token.policy_id);
    } else {
      this.trackProcess(trimmed);
    }
    await this.snapshot(true);
  }

  /** Follow an existing process by its policy id (the token's policy, which is also the script hash). */
  trackProcess(policyId: string) {
    const trimmed = policyId.trim().toLowerCase();
    if (!/^[0-9a-f]{56}$/.test(trimmed)) throw new Error("A process id is the 56-character policy id of its thread token.");
    localStorage.setItem(this.pointerKey, JSON.stringify({ policyId: trimmed } satisfies ProcessPointer));
    this.cached = null;
  }

  private pointer() { return readJson<ProcessPointer>(this.pointerKey); }

  private cached: { at: number; policyId: string; snapshot: ChainSnapshot } | null = null;

  /** Reads the token's full transaction trail from the chain index and rebuilds state and history. */
  async snapshot(force = false): Promise<ChainSnapshot | null> {
    const pointer = this.pointer();
    if (!pointer) return null;
    if (!force && this.cached?.policyId === pointer.policyId && Date.now() - this.cached.at < SNAPSHOT_TTL_MS) {
      return this.cached.snapshot;
    }
    const assetTxs = await this.provider.fetchAssetTxs(pointer.policyId, PROCESS_TOKEN_NAME_HEX);
    const txs = await this.provider.fetchTxInfo([...new Set(assetTxs.map((tx) => tx.tx_hash))]);
    const history = rebuildHistory(txs, pointer.policyId, PROCESS_TOKEN_NAME_HEX);
    await this.attachEvidence(history.records, history.warnings);
    const creation = findCreationTx(txs, pointer.policyId, PROCESS_TOKEN_NAME_HEX);
    if (!creation) throw new Error("The creation transaction of this process was not found.");
    const seed = recoverSeed(creation, pointer.policyId, (candidate) => deriveProcessContract(candidate).policyId);
    const snapshot: ChainSnapshot = { ...history, seed, contract: deriveProcessContract(seed) };
    this.cached = { at: Date.now(), policyId: pointer.policyId, snapshot };
    return snapshot;
  }

  async getProcessId() { return this.pointer()?.policyId ?? null; }
  async getRoles() { return (await this.snapshot())?.datum.roles ?? null; }
  async getWarnings() { return (await this.snapshot())?.warnings ?? []; }

  /** Builds and signs and submits in one go (kept for the ProcessGateway interface). */
  async executeTask(command: ExecuteTaskCommand): Promise<ExecutionRecord> {
    return await this.signAndSubmit(await this.prepareTask(command)) as ExecutionRecord;
  }

  /** Dry run: builds and evaluates the task transaction. Evidence is hashed but not uploaded. */
  async prepareTask(command: ExecuteTaskCommand): Promise<PreparedTransaction> {
    this.reportStatus("Reading the authoritative process UTxO…");
    const snapshot = await this.snapshot(true);
    const stored = snapshot?.instance;
    if (!snapshot || !stored || stored.instanceId !== command.instanceId) throw new Error("Process instance was not found.");
    const transition = getTransition(stored.currentState, command.taskId);
    if (transition.role !== command.role) throw new Error(`${transition.label} requires the ${transition.role} role.`);
    if (transition.evidenceRequired && !command.file) throw new Error(`${transition.label} requires evidence.`);

    const { contract } = snapshot;
    const stateUtxos = await this.provider.fetchAddressUTxOs(contract.scriptAddress, contract.tokenUnit);
    const stateUtxo = selectStateUtxo(stateUtxos, contract.tokenUnit);
    const current = decodeProcessDatum(stateUtxo.output.plutusData!);
    if (current.instanceId !== command.instanceId) throw new Error("The on-chain instance identifier does not match local state.");
    if (current.state !== stored.currentState || current.step !== stored.step) throw new Error("Local process state is stale; refresh before executing a task.");

    const expectedSigner = roleCredential(current, transition.role as Role);
    if (this.connection.paymentKeyHash !== expectedSigner) {
      throw new Error(`${transition.label} must be signed by the ${transition.role} key ${expectedSigner.slice(0, 10)}…; the connected wallet is ${this.connection.paymentKeyHash.slice(0, 10)}…. Switch account in your wallet and reconnect.`);
    }
    const submittedAt = new Date().toISOString();
    const evidence = command.file
      ? await createEvidenceManifest({ file: command.file, processInstanceId: current.instanceId, stepNumber: current.step + 1, taskId: command.taskId, submittedBy: command.role, createdAt: submittedAt })
      : null;
    const evidenceHash = evidence?.manifestHash ?? "";
    const next: ChainProcessDatum = {
      ...current,
      state: transition.to,
      step: current.step + 1,
      latestEvidenceHash: evidenceHash,
    };
    const collateral = await this.connection.wallet.getCollateral();
    if (!collateral.length) throw new Error("Configure an ADA-only collateral UTxO in the connected wallet.");
    const walletUtxos = withoutCollateral(await this.connection.wallet.getUtxos(), collateral);
    this.fetcher.remember([stateUtxo, ...walletUtxos, ...collateral]);

    this.reportStatus("Building and evaluating the state-transition transaction…");
    const unsignedTx = await this.txBuilder()
      .spendingPlutusScriptV3()
      .txIn(stateUtxo.input.txHash, stateUtxo.input.outputIndex, stateUtxo.output.amount, stateUtxo.output.address)
      .txInInlineDatumPresent()
      .txInRedeemerValue(buildExecuteRedeemer(command.taskId, evidenceHash))
      .txInScript(contract.script.code)
      .txOut(contract.scriptAddress, stateUtxo.output.amount)
      .txOutInlineDatumValue(buildProcessDatum(next))
      .requiredSignerHash(expectedSigner)
      .txInCollateral(
        collateral[0].input.txHash,
        collateral[0].input.outputIndex,
        collateral[0].output.amount,
        collateral[0].output.address,
      )
      .changeAddress(this.connection.address)
      .selectUtxosFrom(walletUtxos)
      .complete();

    const file = command.file;
    return this.remember({
      kind: "execute_task", label: transition.label, fromState: current.state, toState: next.state,
      unsignedTx, evidenceManifestHash: evidenceHash || null, builtAt: submittedAt, ...summarizeTx(unsignedTx),
    }, {
      beforeSign: evidence && file ? async () => {
        // Upload before signing: if storage fails, no transaction commits to evidence nobody holds.
        this.reportStatus("Storing evidence off-chain…");
        await this.evidenceStore.putEvidence({ file, ...evidence });
      } : undefined,
      afterConfirm: async (txHash) => {
        const rebuilt = await this.waitForStep(next.step);
        const record = rebuilt?.records.find((item) => item.txHash === txHash);
        if (record) return record;
        // Koios confirmed the transaction but has not indexed it for the asset yet.
        return {
          txHash,
          instanceId: current.instanceId,
          step: next.step,
          taskId: command.taskId,
          taskLabel: transition.label,
          fromState: current.state,
          toState: next.state,
          role: command.role,
          evidenceManifestHash: evidenceHash || null,
          evidenceManifest: evidence?.manifest ?? null,
          submittedAt,
          confirmedAt: new Date().toISOString(),
          status: "confirmed",
          actorKeyHash: expectedSigner,
        };
      },
    });
  }

  /**
   * Separation-of-duties negative test (thesis evaluation). Skips the app's own wallet check and tries
   * the enabled step with the connected wallet although the datum names another key for the role.
   *  - "own-signer": the wallet lists and signs with its own key. The validator must fail (phase 2).
   *  - "role-signer": the wallet lists the role's key as required signer but cannot sign for it.
   *    The ledger must reject the missing witness (phase 1).
   * The body is built with fixed script budgets (no evaluator), evaluated once through Koios/Ogmios
   * for the record, then signed and sent straight to the node, so the node itself decides. Nothing is
   * uploaded; an evidence task carries a random 32-byte commitment so only the signer rule is at stake.
   * A failing script is rejected by the node's mempool, so no collateral is taken.
   */
  async attemptWrongWallet(command: Omit<ExecuteTaskCommand, "file">, variant: WrongWalletVariant): Promise<WrongWalletResult> {
    const snapshot = await this.snapshot(true);
    if (!snapshot || snapshot.instance.instanceId !== command.instanceId) throw new Error("Process instance was not found.");
    const transition = getTransition(snapshot.instance.currentState, command.taskId);
    const { contract } = snapshot;
    const stateUtxo = selectStateUtxo(await this.provider.fetchAddressUTxOs(contract.scriptAddress, contract.tokenUnit), contract.tokenUnit);
    const current = decodeProcessDatum(stateUtxo.output.plutusData!);
    const roleKey = roleCredential(current, transition.role as Role);
    const connectedKey = this.connection.paymentKeyHash;
    if (roleKey === connectedKey) throw new Error(`The connected wallet IS the ${transition.role} key, so this would be a legitimate step. Switch to another role's account for the negative test.`);
    const evidenceHash = transition.evidenceRequired ? randomDigest() : "";
    const next: ChainProcessDatum = { ...current, state: transition.to, step: current.step + 1, latestEvidenceHash: evidenceHash };
    const collateral = await this.connection.wallet.getCollateral();
    if (!collateral.length) throw new Error("Configure an ADA-only collateral UTxO in the connected wallet.");
    const walletUtxos = withoutCollateral(await this.connection.wallet.getUtxos(), collateral);
    this.fetcher.remember([stateUtxo, ...walletUtxos, ...collateral]);
    const listedSigner = variant === "own-signer" ? connectedKey : roleKey;
    this.reportStatus(`Negative test: building ${transition.label} with the wrong wallet…`);
    const unsignedTx = await new MeshTxBuilder({ fetcher: this.fetcher, evaluator: null, network: "preview" })
      .spendingPlutusScriptV3()
      .txIn(stateUtxo.input.txHash, stateUtxo.input.outputIndex, stateUtxo.output.amount, stateUtxo.output.address)
      .txInInlineDatumPresent()
      .txInRedeemerValue(buildExecuteRedeemer(command.taskId, evidenceHash), "Mesh", FIXED_BUDGET)
      .txInScript(contract.script.code)
      .txOut(contract.scriptAddress, stateUtxo.output.amount)
      .txOutInlineDatumValue(buildProcessDatum(next))
      .requiredSignerHash(listedSigner)
      .txInCollateral(collateral[0].input.txHash, collateral[0].input.outputIndex, collateral[0].output.amount, collateral[0].output.address)
      .changeAddress(this.connection.address)
      .selectUtxosFrom(walletUtxos)
      .complete();
    const result: WrongWalletResult = {
      id: variant === "own-signer" ? "W1" : "W2",
      variant,
      network: this.network.label,
      processId: contract.policyId,
      state: current.state,
      step: current.step,
      task: transition.label,
      requiredRole: transition.role,
      roleKey,
      connectedKey,
      listedSigner,
      bodyHash: resolveTxHash(unsignedTx),
      evaluator: "accepted",
      node: "accepted",
      outcome: "MISSED",
      attemptedAt: new Date().toISOString(),
    };
    this.reportStatus("Negative test: evaluating through Ogmios…");
    try { await this.provider.evaluateTx(unsignedTx, [], []); } catch (error) { result.evaluatorRaw = errorMessage(error); result.evaluator = `rejected: ${failureReason(result.evaluatorRaw)}`; }
    this.reportStatus("Negative test: asking the wallet to sign (approve it; the node is expected to refuse it)…");
    let signed: string | null = null;
    try { signed = await this.connection.wallet.signTx(unsignedTx, true, true); } catch (error) {
      result.nodeRaw = errorMessage(error);
      result.node = `not sent: the wallet did not sign (${failureReason(result.nodeRaw)})`;
      result.outcome = "Wallet refused to sign";
    }
    if (signed) {
      this.reportStatus(`Negative test: submitting to the ${this.network.label} node…`);
      try { result.acceptedTxHash = await this.provider.submitTx(signed); } catch (error) {
        result.nodeRaw = errorMessage(error);
        result.node = `rejected: ${failureReason(result.nodeRaw)}`;
        result.outcome = /MissingVKeyWitnesses/.test(result.nodeRaw) ? "Rejected by ledger (phase 1)" : "Rejected by validator (phase 2)";
      }
    }
    this.cached = null;
    return result;
  }

  /** Re-reads the chain until the expected step shows up (Koios indexes a little after confirmation). */
  private async waitForStep(step: number, attempts = 5, pollMs = 3_000) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const snapshot = await this.snapshot(true).catch(() => null);
      if (snapshot && snapshot.instance.step >= step) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return null;
  }

  async getInstance(options: { expectStep?: number } = {}) {
    if (options.expectStep !== undefined) return (await this.waitForStep(options.expectStep))?.instance ?? null;
    return (await this.snapshot())?.instance ?? null;
  }

  async getHistory() { return (await this.snapshot())?.records ?? []; }

  /** History records are rebuilt from each step's inline datum, so their hash is the on-chain value. */
  async getEvidenceCommitment(record: ExecutionRecord): Promise<EvidenceCommitment> {
    return { hash: record.evidenceManifestHash, source: `${this.network.label} datum of tx ${record.txHash.slice(0, 10)}…` };
  }

  /** Stops following the process locally. The chain state is untouched. */
  async reset() {
    localStorage.removeItem(this.pointerKey);
    LEGACY_KEYS.forEach((key) => localStorage.removeItem(key));
    this.cached = null;
  }
}
