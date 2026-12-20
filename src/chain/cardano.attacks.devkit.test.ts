/**
 * Invalid-transaction experiment on a running Yaci DevKit devnet (thesis evaluation).
 *
 * The app refuses these actions before building anything, so each attack builds its transaction
 * directly, the way a hostile client would. Each one is first sent to the devnet's evaluator and then
 * signed and submitted with fixed script budgets, so the cardano-node itself runs the validator and
 * either accepts or rejects it. The two forged outputs are valid ledger transactions; for those the
 * experiment checks that the app and the evidence server's indexer ignore them.
 *
 * Skipped in `npm test`. Run with `npm run devkit:attacks` while the devnet runs (see DEVKIT_RUN.md).
 * Writes devkit-runs/attacks-<time>.json and .md (or ATTACK_REPORT=<file.json>).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MeshTxBuilder } from "@meshsdk/transaction";
import { resolveNativeScriptHash, toNativeScript } from "@meshsdk/core-cst";
import type { Asset, UTxO } from "@meshsdk/common";
import { CardanoGateway } from "./cardano";
import { devkitNetwork } from "../cardano/network";
import { YaciDevkitClient } from "../cardano/yaci";
import { connectDevkitWallet, fundDevkitAccount } from "../cardano/devkit-wallet";
import {
  buildExecuteRedeemer, buildMintRedeemer, buildProcessDatum, decodeProcessDatum, PROCESS_TOKEN_NAME_HEX,
  selectStateUtxo, stateAssets, type ChainProcessDatum,
} from "../cardano/contract";
import { MemoryEvidenceStore } from "../evidence/store";
import type { ConnectedWallet } from "../cardano/wallet";
import type { ExecutionRecord, Role, TaskId } from "../domain/types";

const viaScript = process.env.npm_lifecycle_event === "devkit:attacks";
const storeUrl = process.env.YACI_STORE_URL ?? (viaScript ? "http://localhost:8080/api/v1" : undefined);
const adminUrl = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
const reportPath = process.env.ATTACK_REPORT
  ?? (viaScript ? `devkit-runs/attacks-${new Date().toISOString().replace(/[:.]/g, "-")}.json` : undefined);

// Fixed budgets: the builder does not evaluate, so the node is the one that runs the scripts.
const BUDGET = { mem: 7_000_000, steps: 3_000_000_000 };
const hex32 = (byte: string) => byte.repeat(32);

type Outcome = "Rejected by validator" | "Rejected by ledger" | "Ignored by app and indexer" | "MISSED";

interface AttackResult {
  id: string;
  attack: string;
  rule: string;
  state: string;
  attacker: Role;
  evaluator: string;
  node: string;
  evaluatorRaw?: string;
  nodeRaw?: string;
  outcome: Outcome;
  txHash?: string;
}

const short = (text: string, max = 260) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The ledger or evaluator failure in a few words, for the report table. */
function reason(text: string): string {
  if (/MissingVKeyWitnesses/.test(text)) return "MissingVKeyWitnessesUTXOW: a required signer did not sign (phase 1)";
  if (/ValidationTagMismatch/.test(text)) return "ValidationTagMismatch (IsValid True): the PlutusV3 validator failed (phase 2)";
  if (/EvaluationFailure|ScriptFailures|script failed|Error evaluated/i.test(text)) return "script evaluation failed";
  return short(text, 160);
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");

describe.skipIf(!storeUrl)("invalid transactions on a live devnet", () => {
  const client = new YaciDevkitClient(storeUrl, adminUrl);
  const network = devkitNetwork(client);
  const evidenceStore = new MemoryEvidenceStore();
  const wallets = {} as Record<Role, ConnectedWallet>;
  const results: AttackResult[] = [];
  const legitimate: string[] = [];
  let policyId = "";

  const gatewayFor = (role: Role) => new CardanoGateway(wallets[role], undefined, evidenceStore, network);
  // evaluator null: no local evaluation, the redeemers keep the fixed budgets.
  const builder = () => new MeshTxBuilder({ fetcher: network.fetcher, network: "preview", evaluator: null });

  async function stateOf() {
    const snapshot = (await gatewayFor("applicant").snapshot(true))!;
    const { contract } = snapshot;
    const stateUtxo = selectStateUtxo(await network.reader.fetchAddressUTxOs(contract.scriptAddress, contract.tokenUnit), contract.tokenUnit);
    return { contract, stateUtxo, current: decodeProcessDatum(stateUtxo.output.plutusData!) };
  }

  async function funds(role: Role) {
    const wallet = wallets[role].wallet;
    const collateral = await wallet.getCollateral();
    const key = (utxo: UTxO) => `${utxo.input.txHash}#${utxo.input.outputIndex}`;
    const used = new Set(collateral.map(key));
    const utxos = (await wallet.getUtxos()).filter((utxo) => !used.has(key(utxo)));
    return { collateral: collateral[0], utxos };
  }

  async function legit(role: Role, taskId: TaskId, evidence: boolean) {
    const gateway = gatewayFor(role);
    const instance = (await gateway.getInstance())!;
    const file = evidence ? new File([`attack experiment evidence: ${taskId} ${Date.now()}`], `${taskId}.txt`, { type: "text/plain" }) : undefined;
    const record = await gateway.signAndSubmit(await gateway.prepareTask({ instanceId: instance.instanceId, taskId, role, file })) as ExecutionRecord;
    legitimate.push(record.txHash);
  }

  /** Evaluates, then signs and submits; records what each layer said. */
  async function attempt(meta: Omit<AttackResult, "evaluator" | "node" | "outcome" | "state">, build: () => Promise<string>, expectAccepted = false) {
    const state = (await stateOf()).current.state;
    const unsignedTx = await build();
    let evaluator = "accepted";
    let evaluatorRaw: string | undefined;
    try { await client.evaluateTx(unsignedTx); } catch (error) { evaluatorRaw = short(message(error), 1200); evaluator = `rejected: ${reason(evaluatorRaw)}`; }
    let node = "accepted";
    let nodeRaw: string | undefined;
    let txHash: string | undefined;
    try {
      const signed = await wallets[meta.attacker].wallet.signTx(unsignedTx, true, true);
      txHash = await wallets[meta.attacker].wallet.submitTx(signed);
      await client.waitForConfirmation(txHash);
    } catch (error) { nodeRaw = short(message(error), 1200); node = `rejected: ${reason(nodeRaw)}`; }
    const rejected = node.startsWith("rejected");
    const outcome: Outcome = expectAccepted
      ? (rejected ? "MISSED" : "Ignored by app and indexer")
      : !rejected ? "MISSED" : evaluator.startsWith("rejected") ? "Rejected by validator" : "Rejected by ledger";
    const result = { ...meta, state, evaluator, node, outcome, evaluatorRaw, nodeRaw, ...(expectAccepted && txHash ? { txHash } : {}) };
    results.push(result);
    return result;
  }

  /** A spend of the state UTxO, with every part open to tampering. */
  async function spendAttack(options: {
    attacker: Role;
    task: TaskId;
    evidence?: string;
    datumEvidence?: string;
    next?: (current: ChainProcessDatum) => ChainProcessDatum;
    requiredSigner?: Role;
    output?: (stateUtxo: UTxO, attackerAddress: string) => { address: string; amount: Asset[]; datum: boolean };
    to: ChainProcessDatum["state"];
  }) {
    const { contract, stateUtxo, current } = await stateOf();
    const { collateral, utxos } = await funds(options.attacker);
    const evidence = options.evidence ?? "";
    const next = options.next?.(current) ?? { ...current, state: options.to, step: current.step + 1, latestEvidenceHash: options.datumEvidence ?? evidence };
    const out = options.output?.(stateUtxo, wallets[options.attacker].address) ?? { address: contract.scriptAddress, amount: stateUtxo.output.amount, datum: true };
    let tx = builder()
      .spendingPlutusScriptV3()
      .txIn(stateUtxo.input.txHash, stateUtxo.input.outputIndex, stateUtxo.output.amount, stateUtxo.output.address)
      .txInInlineDatumPresent()
      .txInRedeemerValue(buildExecuteRedeemer(options.task, evidence), "Mesh", BUDGET)
      .txInScript(contract.script.code)
      .txOut(out.address, out.amount);
    if (out.datum) tx = tx.txOutInlineDatumValue(buildProcessDatum(next));
    return tx
      .requiredSignerHash(wallets[options.requiredSigner ?? options.attacker].paymentKeyHash)
      .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
      .changeAddress(wallets[options.attacker].address)
      .selectUtxosFrom(utxos)
      .complete();
  }

  beforeAll(async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    for (const role of ["applicant", "reviewer", "manager", "archivist"] as Role[]) {
      wallets[role] = await connectDevkitWallet(role, network.fetcher);
      await fundDevkitAccount(wallets[role].address, network.fetcher, 100);
    }
    const creator = gatewayFor("applicant");
    const roles = Object.fromEntries(Object.entries(wallets).map(([role, wallet]) => [role, wallet.address]));
    const prepared = await creator.prepareCreateProcess(roles);
    await creator.signAndSubmit(prepared);
    legitimate.push(prepared.txHash);
    policyId = (await creator.getProcessId())!;
    await legit("applicant", "submit_document", true);
  }, 300_000);

  // --- From Submitted (step 1): the only legal move is Start review, by the reviewer. ---

  it("A1 rejects a task signed by another role's key", async () => {
    const result = await attempt({ id: "A1", attack: "Applicant performs Start review and signs it with the applicant key", rule: "required signer is the task's role key", attacker: "applicant" },
      () => spendAttack({ attacker: "applicant", task: "start_review", to: "under_review" }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A2 rejects naming the right role as signer without its signature", async () => {
    const result = await attempt({ id: "A2", attack: "Applicant lists the reviewer as required signer but cannot sign for it", rule: "ledger: every required signer must sign (phase 1)", attacker: "applicant" },
      () => spendAttack({ attacker: "applicant", task: "start_review", to: "under_review", requiredSigner: "reviewer" }));
    expect(result.outcome).toMatch(/^Rejected/);
    expect(result.node).toMatch(/MissingVKeyWitnesses/);
  }, 120_000);

  it("A3 rejects a transition the model does not allow", async () => {
    const result = await attempt({ id: "A3", attack: "Manager approves straight from Submitted, skipping review", rule: "next_state(current, task) must exist", attacker: "manager" },
      () => spendAttack({ attacker: "manager", task: "approve_document", to: "approved", evidence: hex32("ab") }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A4 rejects skipping a step number", async () => {
    const result = await attempt({ id: "A4", attack: "Reviewer starts review but writes step + 2", rule: "next.step == current.step + 1", attacker: "reviewer" },
      () => spendAttack({ attacker: "reviewer", task: "start_review", to: "under_review", next: (c) => ({ ...c, state: "under_review", step: c.step + 2, latestEvidenceHash: "" }) }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A5 rejects rewriting a role in the datum", async () => {
    const result = await attempt({ id: "A5", attack: "Reviewer starts review and makes itself the manager", rule: "role keys unchanged", attacker: "reviewer" },
      () => spendAttack({ attacker: "reviewer", task: "start_review", to: "under_review",
        next: (c) => ({ ...c, state: "under_review", step: c.step + 1, latestEvidenceHash: "", roles: { ...c.roles, manager: c.roles.reviewer } }) }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A6 rejects changing the model hash", async () => {
    const result = await attempt({ id: "A6", attack: "Reviewer starts review and swaps the BPMN model hash", rule: "model hash unchanged", attacker: "reviewer" },
      () => spendAttack({ attacker: "reviewer", task: "start_review", to: "under_review",
        next: (c) => ({ ...c, state: "under_review", step: c.step + 1, latestEvidenceHash: "", modelHash: hex32("ee") }) }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A7 rejects taking the state token out of the script", async () => {
    const result = await attempt({ id: "A7", attack: "Reviewer sends the state token and its ADA to its own wallet", rule: "exactly one continuing output at the script address holds the token", attacker: "reviewer" },
      () => spendAttack({ attacker: "reviewer", task: "start_review", to: "under_review",
        output: (utxo, own) => ({ address: own, amount: utxo.output.amount, datum: false }) }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A8 rejects draining the locked ADA", async () => {
    const result = await attempt({ id: "A8", attack: "Reviewer starts review and keeps 1 of the 3 locked ADA", rule: "continuing value equals input value", attacker: "reviewer" },
      () => spendAttack({ attacker: "reviewer", task: "start_review", to: "under_review",
        output: (utxo) => ({ address: utxo.output.address, datum: true,
          amount: utxo.output.amount.map((asset) => (asset.unit === "lovelace" ? { unit: "lovelace", quantity: "2000000" } : asset)) }) }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A9 rejects minting a second process token", async () => {
    const result = await attempt({ id: "A9", attack: "Applicant mints another PROCESS token under the process policy", rule: "one-shot policy: the seed UTxO must be spent", attacker: "applicant" },
      async () => {
        const { contract, current } = await stateOf();
        const { collateral, utxos } = await funds("applicant");
        return builder()
          .mintPlutusScriptV3()
          .mint("1", contract.policyId, PROCESS_TOKEN_NAME_HEX)
          .mintingScript(contract.script.code)
          .mintRedeemerValue(buildMintRedeemer(), "Mesh", BUDGET)
          .txOut(contract.scriptAddress, stateAssets(contract.tokenUnit))
          .txOutInlineDatumValue(buildProcessDatum({ ...current, state: "draft", step: 0, latestEvidenceHash: "" }))
          .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
          .changeAddress(wallets.applicant.address)
          .selectUtxosFrom(utxos)
          .complete();
      });
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A10 ignores a forged state output without the token", async () => {
    const result = await attempt({ id: "A10", attack: "Archivist pays 3 ADA to the script address with a datum claiming Archived, step 7", rule: "only the output holding the thread token is authentic", attacker: "archivist" },
      async () => {
        const { contract, current } = await stateOf();
        const { utxos } = await funds("archivist");
        return builder()
          .txOut(contract.scriptAddress, [{ unit: "lovelace", quantity: "3000000" }])
          .txOutInlineDatumValue(buildProcessDatum({ ...current, state: "archived", step: 7, latestEvidenceHash: "" }))
          .changeAddress(wallets.archivist.address)
          .selectUtxosFrom(utxos)
          .complete();
      }, true);
    expect(result.outcome).toBe("Ignored by app and indexer");
  }, 120_000);

  it("A11 ignores a look-alike PROCESS token from another policy", async () => {
    const result = await attempt({ id: "A11", attack: "Archivist mints its own token named PROCESS and locks it at the script address with an Archived datum", rule: "the token must be under the process policy", attacker: "archivist" },
      async () => {
        const { contract, current } = await stateOf();
        const { utxos } = await funds("archivist");
        const script = toNativeScript({ type: "sig", keyHash: wallets.archivist.paymentKeyHash });
        const fakePolicy = resolveNativeScriptHash({ type: "sig", keyHash: wallets.archivist.paymentKeyHash });
        return builder()
          .mint("1", fakePolicy, PROCESS_TOKEN_NAME_HEX)
          .mintingScript(script.toCbor())
          .txOut(contract.scriptAddress, [{ unit: "lovelace", quantity: "3000000" }, { unit: `${fakePolicy}${PROCESS_TOKEN_NAME_HEX}`, quantity: "1" }])
          .txOutInlineDatumValue(buildProcessDatum({ ...current, state: "archived", step: 7, latestEvidenceHash: "" }))
          .changeAddress(wallets.archivist.address)
          .selectUtxosFrom(utxos)
          .complete();
      }, true);
    expect(result.outcome).toBe("Ignored by app and indexer");
  }, 120_000);

  // --- From Under review (step 2), after the legitimate Start review. ---

  it("A12 rejects an evidence-bearing task without evidence", async () => {
    await legit("reviewer", "start_review", false);
    const result = await attempt({ id: "A12", attack: "Manager approves with an empty evidence commitment", rule: "tasks that require evidence carry a 32-byte hash", attacker: "manager" },
      () => spendAttack({ attacker: "manager", task: "approve_document", to: "approved", evidence: "" }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 180_000);

  it("A13 rejects a datum commitment that differs from the redeemer's", async () => {
    const result = await attempt({ id: "A13", attack: "Manager approves, committing one evidence hash in the redeemer and another in the datum", rule: "next.latest_evidence_hash == redeemer evidence hash", attacker: "manager" },
      () => spendAttack({ attacker: "manager", task: "approve_document", to: "approved", evidence: hex32("aa"), datumEvidence: hex32("bb") }));
    expect(result.outcome).toBe("Rejected by validator");
  }, 120_000);

  it("A14 and the end: rejects evidence on a task that takes none, ignores the forged outputs, completes", async () => {
    const { contract, current } = await stateOf();
    expect(current).toMatchObject({ state: "under_review", step: 2 });
    // The forged outputs really are at the script address…
    const atScript = await client.fetchAddressUTxOs(contract.scriptAddress);
    expect(atScript.length).toBeGreaterThanOrEqual(3);
    // …but the app's history and the server's indexer follow the token only.
    await legit("manager", "approve_document", true);
    const a14 = await attempt({ id: "A14", attack: "Archivist archives but smuggles in an evidence hash", rule: "tasks without evidence carry an empty hash", attacker: "archivist" },
      () => spendAttack({ attacker: "archivist", task: "archive_document", to: "archived", evidence: hex32("cd") }));
    expect(a14.outcome).toBe("Rejected by validator");
    await legit("archivist", "archive_document", false);
    const gateway = gatewayFor("archivist");
    expect((await gateway.getInstance())?.currentState).toBe("archived");
    expect((await gateway.getHistory()).map((record) => record.txHash)).toEqual(legitimate);
    expect(await gateway.getWarnings()).toEqual([]);
    const sync = await import("../../evidence-server/chain-sync.mjs" as string);
    const source = sync.createYaciClient(storeUrl);
    const txs = await source.txInfo((await source.assetTxs(policyId)).map((row: { tx_hash: string }) => row.tx_hash));
    const indexed = sync.buildSync(txs, policyId);
    expect(indexed.warnings).toEqual([]);
    expect(indexed.transitions.map((step: { txHash: string }) => step.txHash)).toEqual(legitimate);
    expect(results.filter((item) => item.outcome === "MISSED")).toEqual([]);
  }, 300_000);

  afterAll(() => {
    if (!reportPath || !results.length) return;
    mkdirSync(dirname(reportPath), { recursive: true });
    const report = { network: "yaci-devkit", storeUrl, policyId, finishedAt: new Date().toISOString(), legitimateTxs: legitimate, attacks: results };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    const rows = results.map((r) => `| ${r.id} | ${r.attack} | ${r.state} | ${r.rule} | ${r.outcome} |`).join("\n");
    const details = results.map((r) => `- **${r.id}** (${r.attacker}): evaluator ${r.evaluator}; node ${r.node}${r.txHash ? `; forged output in tx \`${r.txHash}\`` : ""}`).join("\n");
    const stopped = results.filter((r) => r.outcome !== "MISSED").length;
    writeFileSync(reportPath.replace(/\.json$/, ".md"), `# Invalid-transaction experiment (Yaci DevKit)\n\nProcess \`${policyId}\`, finished ${report.finishedAt}. `
      + `${stopped}/${results.length} attacks stopped; legitimate trail ${legitimate.length} transactions, ending Archived.\n\n`
      + `| Case | Attack | State | Rule | Outcome |\n|---|---|---|---|---|\n${rows}\n\n## Details\n\n${details}\n`);
  });
});
