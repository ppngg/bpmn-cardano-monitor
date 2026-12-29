/**
 * Offline runs of the Preview transactions with four real signing keys. Koios is mocked over a small
 * ledger; its Ogmios evaluator is replaced by Mesh's local Scalus evaluator, so the real Aiken
 * validator runs against the real transactions. This proves the build, evaluate and sign path end to
 * end without network access. It does not prove the ledger accepts the transactions: only a live
 * submission does (devkit:test and the Preview runs).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  type IFetcher,
  type UTxO,
} from "@meshsdk/common";
import {
  OfflineEvaluatorScalus,
  deserializeTx,
  fromTxUnspentOutput,
  resolvePaymentKeyHash,
  resolveTxHash,
  TransactionId,
  TransactionInput,
  TransactionUnspentOutput,
} from "@meshsdk/core-cst";
import { MeshWallet } from "@meshsdk/wallet";
import { CardanoGateway, type AwaitingSignature } from "./cardano";
import { MemoryCoordination } from "../evidence/coordination";
import { validSignatures } from "../cardano/cosign";
import type { ExecutionRecord, ProcessInstance, Role, TaskId } from "../domain/types";
import { MemoryEvidenceStore } from "../evidence/store";
import { decodeProcessDatum } from "../cardano/contract";
import type { ConnectedWallet } from "../cardano/wallet";

const ROLES: Role[] = ["applicant", "reviewer", "manager", "archivist"];
const accounts = {} as Record<Role, { signer: MeshWallet; address: string; keyHash: string }>;

beforeAll(async () => {
  for (const [index, role] of ROLES.entries()) {
    const signer = new MeshWallet({ networkId: 0, key: { type: "cli", payment: `5820${`0${index + 1}`.repeat(32)}` } });
    await signer.init();
    const address = await signer.getChangeAddress();
    accounts[role] = { signer, address, keyHash: resolvePaymentKeyHash(address) };
  }
});

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function outputsOf(txHex: string): UTxO[] {
  const tx = deserializeTx(txHex);
  return tx.body().outputs().map((output, index) =>
    fromTxUnspentOutput(new TransactionUnspentOutput(new TransactionInput(TransactionId(tx.getId()), BigInt(index)), output)));
}

function spentKeys(txHex: string): Set<string> {
  return new Set(deserializeTx(txHex).body().inputs().values().map((input) => `${input.transactionId()}#${input.index()}`));
}

const toKoios = (utxo: UTxO) => ({
  tx_hash: utxo.input.txHash, tx_index: utxo.input.outputIndex, payment_addr: { bech32: utxo.output.address },
  value: utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
  asset_list: utxo.output.amount.filter((a) => a.unit !== "lovelace").map((a) => ({ policy_id: a.unit.slice(0, 56), asset_name: a.unit.slice(56), quantity: a.quantity })),
  inline_datum: utxo.output.plutusData ? { bytes: utxo.output.plutusData } : null,
});

describe("Preview transaction dry run", () => {
  let ledger: UTxO[];
  let chainTxs: Array<{ hash: string; inputs: UTxO[]; outputs: UTxO[]; height: number }>;
  const calls: string[] = [];
  /** Koios as it was after the Dijkstra hard fork: no epoch_params, no tx_info rows, an evaluator that lags. */
  let koiosBehind = false;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    chainTxs = [];
    koiosBehind = false;
    ledger = ROLES.flatMap((role, index) => [["a", "100000000"], ["b", "5000000"]].map(([kind, quantity]): UTxO => ({
      input: { txHash: `${kind}${index}`.repeat(32), outputIndex: 0 },
      output: { address: accounts[role].address, amount: [{ unit: "lovelace", quantity }] },
    })));
    const find = (hash: string) => ledger.filter((utxo) => utxo.input.txHash === hash);
    const scalus = new OfflineEvaluatorScalus({ fetchUTxOs: async (hash: string) => find(hash) } as unknown as IFetcher, "preview");
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.split("/api/v1/")[1];
      if (path.startsWith("asset_txs")) {
        const query = new URLSearchParams(path.split("?")[1]);
        const unit = `${query.get("_asset_policy")}${query.get("_asset_name")}`;
        calls.push("asset_txs");
        return json(chainTxs.filter((tx) => [...tx.inputs, ...tx.outputs].some((utxo) => utxo.output.amount.some((a) => a.unit === unit)))
          .map((tx) => ({ tx_hash: tx.hash, block_height: tx.height, block_time: 1_766_000_000 + tx.height })));
      }
      calls.push(path.split("?")[0]);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path === "tip") return json([{ epoch_no: 1200 }]);
      if (path.startsWith("epoch_params")) {
        const p = DEFAULT_PROTOCOL_PARAMETERS;
        if (koiosBehind) return new Response('{"code":"42804"}', { status: 400 });
        return json([{
          epoch_no: 1200, min_fee_a: p.minFeeA, min_fee_b: p.minFeeB, max_block_size: p.maxBlockSize,
          max_tx_size: p.maxTxSize, max_bh_size: p.maxBlockHeaderSize, key_deposit: String(p.keyDeposit),
          pool_deposit: String(p.poolDeposit), decentralisation: null, min_pool_cost: p.minPoolCost,
          price_mem: p.priceMem, price_step: p.priceStep, max_tx_ex_mem: p.maxTxExMem, max_tx_ex_steps: p.maxTxExSteps,
          max_block_ex_mem: p.maxBlockExMem, max_block_ex_steps: p.maxBlockExSteps, max_val_size: p.maxValSize,
          collateral_percent: p.collateralPercent, max_collateral_inputs: p.maxCollateralInputs,
          coins_per_utxo_size: String(p.coinsPerUtxoSize), min_fee_ref_script_cost_per_byte: p.minFeeRefScriptCostPerByte,
          cost_models: { PlutusV1: DEFAULT_V1_COST_MODEL_LIST, PlutusV2: DEFAULT_V2_COST_MODEL_LIST, PlutusV3: DEFAULT_V3_COST_MODEL_LIST },
        }]);
      }
      if (path === "cli_protocol_params") {
        const p = DEFAULT_PROTOCOL_PARAMETERS;
        return json({
          txFeePerByte: p.minFeeA, txFeeFixed: p.minFeeB, maxBlockBodySize: p.maxBlockSize, maxTxSize: p.maxTxSize, maxBlockHeaderSize: p.maxBlockHeaderSize,
          stakeAddressDeposit: p.keyDeposit, stakePoolDeposit: p.poolDeposit, minPoolCost: p.minPoolCost,
          executionUnitPrices: { priceMemory: p.priceMem, priceSteps: p.priceStep },
          maxTxExecutionUnits: { memory: Number(p.maxTxExMem), steps: Number(p.maxTxExSteps) },
          maxBlockExecutionUnits: { memory: Number(p.maxBlockExMem), steps: Number(p.maxBlockExSteps) },
          maxValueSize: p.maxValSize, collateralPercentage: p.collateralPercent, maxCollateralInputs: p.maxCollateralInputs,
          utxoCostPerByte: p.coinsPerUtxoSize, minFeeRefScriptCostPerByte: p.minFeeRefScriptCostPerByte,
          costModels: { PlutusV1: DEFAULT_V1_COST_MODEL_LIST, PlutusV2: DEFAULT_V2_COST_MODEL_LIST, PlutusV3: DEFAULT_V3_COST_MODEL_LIST },
        });
      }
      if (path === "tx_status") {
        return json(body._tx_hashes.map((hash: string) => ({ tx_hash: hash, num_confirmations: chainTxs.some((tx) => tx.hash === hash) ? 1 : null })));
      }
      if (path === "tx_utxos") {
        const bare = (utxo: UTxO) => ({ ...toKoios(utxo), inline_datum: undefined });
        return json(chainTxs.filter((tx) => body._tx_hashes.includes(tx.hash)).map((tx) => ({ tx_hash: tx.hash, inputs: tx.inputs.map(bare), outputs: tx.outputs.map(bare) })));
      }
      if (path === "utxo_info") {
        return json(chainTxs.flatMap((tx) => tx.outputs.map((utxo) => ({ ...toKoios(utxo), block_height: tx.height, block_time: 1_766_000_000 + tx.height })))
          .filter((row) => body._utxo_refs.includes(`${row.tx_hash}#${row.tx_index}`)));
      }
      if (path === "ogmios" && koiosBehind) {
        // What Koios answered for a creation (3004) and for a task (3110) on 2026-12-28.
        const code = deserializeTx(body.params.transaction.cbor).body().mint() ? 3004 : 3110;
        return new Response(JSON.stringify({ error: { code: 3010, data: [{ error: { code } }] } }), { status: 400 });
      }
      if (path === "ogmios") {
        expect(body.params.additionalUtxo).toEqual([]);
        const actions = await scalus.evaluateTx(body.params.transaction.cbor);
        return json({ result: actions.map((action) => ({
          validator: { index: action.index, purpose: action.tag.toLowerCase() },
          budget: { memory: action.budget.mem, cpu: action.budget.steps },
        })) });
      }
      if (path === "address_info") {
        const address = body._addresses[0];
        return json([{ utxo_set: ledger.filter((utxo) => utxo.output.address === address).map((utxo) => ({
          tx_hash: utxo.input.txHash, tx_index: utxo.input.outputIndex,
          value: utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
          asset_list: utxo.output.amount.filter((a) => a.unit !== "lovelace").map((a) => ({ policy_id: a.unit.slice(0, 56), asset_name: a.unit.slice(56), quantity: a.quantity })),
          inline_datum: utxo.output.plutusData ? { bytes: utxo.output.plutusData } : null,
        })) }]);
      }
      if (path === "tx_info") {
        if (koiosBehind) return json([]);
        if (body._inputs === false && body._scripts === true) throw new TypeError("Failed to fetch"); // the builder must not need this output lookup
        // Like Koios: without _scripts, outputs carry no inline datum.
        // Like Koios: datum CBOR bytes only with both _scripts and _bytecode.
        const shape = (utxo: UTxO) => body._scripts === true && body._bytecode === true
          ? toKoios(utxo)
          : { ...toKoios(utxo), inline_datum: utxo.output.plutusData ? { value: {} } : null };
        return json(body._tx_hashes.flatMap((hash: string) => {
          const tx = chainTxs.find((item) => item.hash === hash);
          if (tx) return [{ tx_hash: hash, block_height: tx.height, block_time: 1_766_000_000 + tx.height, inputs: tx.inputs.map(shape), outputs: tx.outputs.map(shape) }];
          const outputs = find(hash);
          return outputs.length ? [{ tx_hash: hash, block_height: 1, outputs: outputs.map(shape) }] : [];
        }));
      }
      throw new Error(`unexpected Koios call ${path}`);
    }));
  });

  afterEach(() => vi.unstubAllGlobals());

  let submitted: string[];
  let signatures: number;
  let evidenceStore: MemoryEvidenceStore;
  let coordination: MemoryCoordination;
  beforeEach(() => { submitted = []; signatures = 0; evidenceStore = new MemoryEvidenceStore(); coordination = new MemoryCoordination(); });

  const isCollateral = (utxo: UTxO) => utxo.input.txHash.startsWith("b") && /^(..)\1+$/.test(utxo.input.txHash);
  /** `alsoOwns` adds outputs to the wallet, as if they were this person's. */
  function gatewayFor(role: Role, alsoOwns: (utxo: UTxO) => boolean = () => false) {
    const { signer, address, keyHash } = accounts[role];
    const mine = () => ledger.filter((utxo) => utxo.output.address === address || alsoOwns(utxo));
    const wallet = {
      getUtxos: async () => mine(),
      getCollateral: async () => mine().filter(isCollateral),
      signTx: async (tx: string) => { signatures += 1; return signer.signTx(tx, true, true); },
      submitTx: async (tx: string) => {
        // The ledger's own rule: every listed signer must have signed.
        const required = (deserializeTx(tx).body().requiredSigners()?.toCore() ?? []).map(String);
        const signed = await validSignatures(tx);
        expect(required.every((key) => signed.includes(key))).toBe(true);
        const spent = spentKeys(tx);
        const isSpent = (utxo: UTxO) => spent.has(`${utxo.input.txHash}#${utxo.input.outputIndex}`);
        if (ledger.filter(isSpent).length !== spent.size) throw new Error("BadInputsUTxO");
        chainTxs.push({ hash: resolveTxHash(tx), inputs: ledger.filter(isSpent), outputs: outputsOf(tx), height: chainTxs.length + 10 });
        ledger = [...ledger.filter((utxo) => !isSpent(utxo)), ...outputsOf(tx)];
        submitted.push(tx);
        return resolveTxHash(tx);
      },
    };
    const connection = { wallet, walletId: "mock", address, paymentKeyHash: keyHash, networkId: 0 } as unknown as ConnectedWallet;
    return new CardanoGateway(connection, undefined, evidenceStore, undefined, coordination);
  }

  const assignments = () => Object.fromEntries(ROLES.map((role) => [role, accounts[role].address]));
  const text = (name: string, content = name) => new File([content], name, { type: "text/plain" });
  const create = async () => await gatewayFor("applicant").createProcess("applicant", assignments());
  const prepare = async (role: Role, taskId: TaskId, files: File[] = []) => {
    const gateway = gatewayFor(role);
    const { instanceId } = (await gateway.getInstance())!;
    return { gateway, prepared: await gateway.prepareTask({ instanceId, taskId, role, files }) };
  };
  const run = async (role: Role, taskId: TaskId, files: File[] = []) => {
    const { gateway, prepared } = await prepare(role, taskId, files);
    return gateway.signAndSubmit(prepared);
  };
  /** The second signature, given in the second person's own session. */
  const coSign = async (role: Role) => {
    const gateway = gatewayFor(role);
    const prepared = await gateway.prepareCoSign((await gateway.getPendingSignature())!);
    return { prepared, record: await gateway.signAndSubmit(prepared) as ExecutionRecord };
  };
  const lovelace = (role: Role) => ledger.filter((utxo) => utxo.output.address === accounts[role].address)
    .reduce((sum, utxo) => sum + BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity), 0n);

  it("builds, evaluates and chains the creation and Submit-document transactions", async () => {
    const instance = await create();
    expect(instance.currentState).toBe("draft");
    const gateway = gatewayFor("applicant");
    // A process can be found again from its creation tx hash alone.
    const policyId = await gateway.getProcessId();
    await gateway.reset();
    await gateway.trackProcessOrCreationTx(resolveTxHash(submitted[0]));
    expect(await gateway.getProcessId()).toBe(policyId);
    expect(calls).toContain("epoch_params");

    const record = await run("applicant", "submit_document", [text("proposal.txt"), text("budget.txt"), text("site.txt")]) as ExecutionRecord;
    expect(record.toState).toBe("submitted");
    expect(record.evidenceManifestHash).toMatch(/^[0-9a-f]{64}$/);
    // Evidence is stored off-chain before the transaction is signed: one manifest, three files.
    expect(evidenceStore.manifests.has(record.evidenceManifestHash!)).toBe(true);
    expect(evidenceStore.files.size).toBe(3);

    const stateOutput = outputsOf(submitted[1]).find((utxo) => utxo.output.plutusData)!;
    const datum = decodeProcessDatum(stateOutput.output.plutusData!);
    expect(datum).toMatchObject({ state: "submitted", step: 1, latestEvidenceHash: record.evidenceManifestHash, depositor: accounts.applicant.keyHash });
    expect(coordination.timings.map((timing) => timing.step)).toEqual([0, 1]);
  }, 120_000);

  it("dry run builds and evaluates without signing, uploading or submitting", async () => {
    const gateway = gatewayFor("applicant");
    const creation = await gateway.prepareCreateProcess(assignments());
    expect(creation).toMatchObject({ kind: "create_process", toState: "draft", evidenceManifestHash: null });
    expect(creation.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(BigInt(creation.feeLovelace)).toBeGreaterThan(0n);
    expect(creation.scripts).toEqual([expect.objectContaining({ purpose: "mint", index: 0 })]);
    expect(signatures).toBe(0);
    expect(submitted).toHaveLength(0);
    expect(await gateway.getProcessId()).toBeNull();

    const instance = await gateway.signAndSubmit(creation) as ProcessInstance;
    expect(submitted).toHaveLength(1);
    expect(resolveTxHash(submitted[0])).toBe(creation.txHash);
    await expect(gateway.signAndSubmit(creation)).rejects.toThrow(/already submitted/);

    const task = await gateway.prepareTask({ instanceId: instance.instanceId, taskId: "submit_document", role: "applicant", files: [text("evidence.txt")] });
    expect(task).toMatchObject({ kind: "execute_task", fromState: "draft", toState: "submitted" });
    expect(task.scripts).toEqual([expect.objectContaining({ purpose: "spend" })]);
    expect(evidenceStore.manifests.size).toBe(0);
    expect(signatures).toBe(1);

    gateway.discard(task);
    await expect(gateway.signAndSubmit(task)).rejects.toThrow(/build it again/);
    expect(submitted).toHaveLength(1);
    expect(evidenceStore.manifests.size).toBe(0);
  }, 120_000);

  it("refuses to create a process where one key holds two roles", async () => {
    await expect(gatewayFor("applicant").prepareCreateProcess({ ...assignments(), manager: accounts.reviewer.address })).rejects.toThrow(/needs its own key/);
    await expect(gatewayFor("applicant").prepareCreateProcess()).rejects.toThrow(/needs its own key/);
  });

  it.each([
    ["with every Koios function working", false],
    ["while Koios lags behind a hard fork", true],
  ])("runs an approval with two-person tasks, an archive record and the closing, %s", async (_, behind) => {
    koiosBehind = behind;
    const before = lovelace("applicant");
    await create();
    await run("applicant", "submit_document", [text("proposal.txt"), text("budget.txt")]);
    await run("reviewer", "start_review");

    // The reviewer signs first. Nothing reaches the chain until the manager has signed too.
    const sent = submitted.length;
    const first = await run("reviewer", "approve_document", [text("review.txt")]) as AwaitingSignature;
    expect(first.awaiting).toEqual(["manager"]);
    expect(submitted).toHaveLength(sent);
    const { prepared, record } = await coSign("manager");
    expect(prepared).toMatchObject({ kind: "co_sign", txHash: first.txHash, toState: "approved" });
    expect(record).toMatchObject({ taskId: "approve_document", toState: "approved", signers: ["reviewer", "manager"], txHash: first.txHash });
    expect((await validSignatures(submitted.at(-1)!)).sort()).toEqual([accounts.reviewer.keyHash, accounts.manager.keyHash].sort());
    await vi.waitFor(() => expect(coordination.pending.size).toBe(0));
    expect(coordination.timings.at(-1)).toMatchObject({ label: "Approve document", firstSignedAt: expect.any(String) });

    // Closing is not offered before the end.
    await expect(gatewayFor("applicant").prepareClose()).rejects.toThrow(/only at its end/);

    await run("archivist", "archive_document");
    const archived = (await coSign("manager")).record;
    const manifest = archived.evidenceManifest!;
    expect(manifest.schemaVersion === 2 && manifest.files.map((file) => file.fileName)).toEqual(["archive-record.json"]);
    const listed = JSON.parse(await evidenceStore.files.get((manifest as { files: Array<{ fileHash: string }> }).files[0].fileHash)!.text());
    expect(listed.evidence.map((item: { step: number; files: unknown[] }) => [item.step, item.files.length])).toEqual([[1, 2], [3, 1]]);

    await expect(gatewayFor("applicant").prepareCancel()).rejects.toThrow(/already ended/);
    // The depositor gets 3 ADA back; everybody else is refused.
    await expect(gatewayFor("manager").prepareClose()).rejects.toThrow(/paid the deposit/);
    const gateway = gatewayFor("applicant");
    const closing = await gateway.prepareClose();
    expect(closing.scripts.map((script) => script.purpose).sort()).toEqual(["mint", "spend"]);
    const closed = await gateway.signAndSubmit(closing) as ProcessInstance;
    expect(closed).toMatchObject({ currentState: "archived", step: 4, closedTxHash: closing.txHash });
    expect(ledger.some((utxo) => utxo.output.plutusData)).toBe(false);
    const fees = submitted.filter((_, index) => [0, 1, submitted.length - 1].includes(index)).reduce((sum, tx) => sum + deserializeTx(tx).body().fee(), 0n);
    expect(lovelace("applicant")).toBe(before - fees); // only fees were spent
    expect((await gateway.getHistory()).map((item) => item.taskId)).toEqual(["create_process", "submit_document", "start_review", "approve_document", "archive_document", "close_process"]);
    expect(await gateway.getWarnings()).toEqual([]);
    await expect(gateway.prepareClose()).rejects.toThrow(/is closed/);
    for (const [index, tx] of submitted.entries()) console.info(`dry-run tx ${index} fee=${deserializeTx(tx).body().fee()} size=${tx.length / 2}B`);
  }, 240_000);

  it("ends a rejected and a withdrawn process, and closes both", async () => {
    await create();
    await run("applicant", "submit_document", [text("proposal.txt")]);
    await run("reviewer", "start_review");
    await run("reviewer", "reject_document", [text("reasons.txt")]);
    expect((await coSign("manager")).record).toMatchObject({ toState: "rejected" });
    const gateway = gatewayFor("applicant");
    expect(await gateway.signAndSubmit(await gateway.prepareClose())).toMatchObject({ currentState: "rejected", closedTxHash: expect.any(String) });

    await gateway.reset();
    await create();
    await run("applicant", "submit_document", [text("proposal.txt")]);
    await run("reviewer", "start_review");
    await run("reviewer", "request_revision", [text("comments.txt")]);
    expect(await run("applicant", "withdraw_document")).toMatchObject({ toState: "withdrawn", evidenceManifestHash: null });
    const last = gatewayFor("applicant");
    expect(await last.signAndSubmit(await last.prepareClose())).toMatchObject({ currentState: "withdrawn", closedTxHash: expect.any(String) });
  }, 240_000);

  it("cancels a stuck process only when the depositor and the manager both sign", async () => {
    await expect(gatewayFor("manager").prepareCreateProcess(assignments())).rejects.toThrow(/manager cannot create the process/);
    const before = lovelace("applicant");
    await create();
    await run("applicant", "submit_document", [text("proposal.txt")]);
    await expect(gatewayFor("manager").prepareCancel()).rejects.toThrow(/paid the deposit/);

    const applicant = gatewayFor("applicant");
    const cancellation = await applicant.prepareCancel();
    expect(cancellation).toMatchObject({ kind: "cancel_process", waitsFor: ["manager"], step: 2 });
    expect(await applicant.signAndSubmit(cancellation)).toMatchObject({ awaiting: ["manager"] });
    expect(submitted).toHaveLength(2); // nothing sent yet
    const pending = (await gatewayFor("manager").getPendingSignature())!;
    await expect(gatewayFor("reviewer").prepareCoSign(pending)).rejects.toThrow(/signature of the manager/);

    // An ordinary step offered to the manager as if it were a cancellation.
    const { prepared: review } = await prepare("reviewer", "start_review");
    await expect(gatewayFor("manager").prepareCoSign({ ...pending, txCbor: review.unsignedTx, txHash: review.txHash }))
      .rejects.toThrow(/Do not sign.*does not burn the process token.*does not return the 3 ADA/);

    const manager = gatewayFor("manager");
    const ended = await manager.signAndSubmit(await manager.prepareCoSign(pending)) as ProcessInstance;
    expect(ended).toMatchObject({ currentState: "submitted", closedTxHash: cancellation.txHash });
    expect(ledger.some((utxo) => utxo.output.plutusData)).toBe(false);
    expect(lovelace("applicant")).toBe(before - submitted.reduce((sum, tx) => sum + deserializeTx(tx).body().fee(), 0n));
    expect((await manager.getHistory()).at(-1)).toMatchObject({ taskId: "cancel_process", role: "depositor", signers: ["depositor", "manager"] });
    expect(await manager.getWarnings()).toEqual([]);
    await expect(prepare("reviewer", "start_review")).rejects.toThrow(/closed or cancelled/);
  }, 240_000);

  it("the second signer refuses a transaction or evidence that was changed in between", async () => {
    await create();
    await run("applicant", "submit_document", [text("proposal.txt")]);
    await run("reviewer", "start_review");
    await run("reviewer", "approve_document", [text("review.txt")]);
    const manager = gatewayFor("manager");
    const pending = (await manager.getPendingSignature())!;
    // Nobody but the manager can add the second signature.
    await expect(gatewayFor("archivist").prepareCoSign(pending)).rejects.toThrow(/needs the signature of the manager/);

    await expect(manager.prepareCoSign({ ...pending, taskId: "reject_document" })).rejects.toThrow(/Do not sign.*not the one this task leads to/);
    await expect(manager.prepareCoSign({ ...pending, evidenceManifestHash: "00".repeat(32) })).rejects.toThrow(/Do not sign/);
    await expect(manager.prepareCoSign({ ...pending, firstSigner: accounts.manager.keyHash })).rejects.toThrow(/first signature is missing/);
    // The transaction would use the second signer's own collateral or funds.
    const reviewers = (collateral: boolean) => (utxo: UTxO) => utxo.output.address === accounts.reviewer.address && isCollateral(utxo) === collateral;
    await expect(gatewayFor("manager", reviewers(true)).prepareCoSign(pending)).rejects.toThrow(/Do not sign.*collateral from your own wallet/);
    await expect(gatewayFor("manager", reviewers(false)).prepareCoSign(pending)).rejects.toThrow(/Do not sign.*spend funds from your own wallet/);
    // Another transaction, signed by nobody, offered in its place.
    const { prepared } = await prepare("reviewer", "approve_document", [text("other.txt")]);
    await expect(manager.prepareCoSign({ ...pending, txCbor: prepared.unsignedTx, txHash: prepared.txHash })).rejects.toThrow(/first signature is missing/);
    // The evidence file changed after the first signature.
    const manifest = JSON.parse(new TextDecoder().decode(evidenceStore.manifests.get(pending.evidenceManifestHash!)!));
    const original = evidenceStore.files.get(manifest.files[0].fileHash)!;
    evidenceStore.files.set(manifest.files[0].fileHash, new Blob(["changed"]));
    await expect(manager.prepareCoSign(pending)).rejects.toThrow(/evidence did not pass the check/);
    evidenceStore.files.set(manifest.files[0].fileHash, original);
    expect((await coSign("manager")).record.toState).toBe("approved");
    expect(submitted).toHaveLength(4);
  }, 240_000);

  it("refuses to archive when earlier evidence was altered", async () => {
    await create();
    await run("applicant", "submit_document", [text("proposal.txt")]);
    await run("reviewer", "start_review");
    await run("reviewer", "approve_document", [text("review.txt")]);
    await coSign("manager");
    const [hash] = evidenceStore.files.keys();
    evidenceStore.files.set(hash, new Blob(["changed"]));
    await expect(run("archivist", "archive_document")).rejects.toThrow(/cannot be archived/);
  }, 240_000);
});
