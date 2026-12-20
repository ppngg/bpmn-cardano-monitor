/**
 * Full process lifecycle on a running Yaci DevKit devnet (real cardano-node, real ledger rules).
 * Skipped in `npm test`; run it with `npm run devkit:test` while the devnet runs (see DEVKIT_RUN.md).
 *
 * Unlike the offline dry run, every transaction is signed, submitted, included in a block and
 * read back from the devnet's indexer. Each role signs with its own DevKit account, so this run
 * also exercises separation of duties. With DEVKIT_REPORT=<file.json> the measured hashes,
 * fees, sizes, script budgets and latencies are written out for the Phase 2 report.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deserializeTx } from "@meshsdk/core-cst";
import { CardanoGateway, type PreparedTransaction } from "./cardano";
import { devkitNetwork } from "../cardano/network";
import { YaciDevkitClient } from "../cardano/yaci";
import { connectDevkitWallet, fundDevkitAccount } from "../cardano/devkit-wallet";
import { MemoryEvidenceStore } from "../evidence/store";
import type { ConnectedWallet } from "../cardano/wallet";
import type { ExecutionRecord, ProcessInstance, Role, TaskId } from "../domain/types";

// `npm run devkit:test` turns this on with the DevKit's default ports; plain `npm test` skips it.
const viaScript = process.env.npm_lifecycle_event === "devkit:test";
const storeUrl = process.env.YACI_STORE_URL ?? (viaScript ? "http://localhost:8080/api/v1" : undefined);
const adminUrl = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
const reportPath = process.env.DEVKIT_REPORT
  ?? (viaScript ? `devkit-runs/devkit-run-${new Date().toISOString().replace(/[:.]/g, "-")}.json` : undefined);

interface StepResult {
  step: number;
  label: string;
  role: Role | "applicant";
  signerKeyHash: string;
  /** Required signers in the submitted body (signing does not change the body, so same tx hash). */
  requiredSigners: string[];
  txHash: string;
  feeLovelace: string;
  sizeBytes: number;
  scripts: PreparedTransaction["scripts"];
  evidenceManifestHash: string | null;
  buildMs: number;
  submitToConfirmMs: number;
}

const path: Array<{ taskId: TaskId; role: Role; evidence: boolean }> = [
  { taskId: "submit_document", role: "applicant", evidence: true },
  { taskId: "start_review", role: "reviewer", evidence: false },
  { taskId: "request_revision", role: "reviewer", evidence: true },
  { taskId: "resubmit_document", role: "applicant", evidence: true },
  { taskId: "start_review", role: "reviewer", evidence: false },
  { taskId: "approve_document", role: "manager", evidence: true },
  { taskId: "archive_document", role: "archivist", evidence: false },
];

describe.skipIf(!storeUrl)("Yaci DevKit lifecycle (live devnet)", () => {
  const client = new YaciDevkitClient(storeUrl, adminUrl);
  const network = devkitNetwork(client);
  const evidenceStore = new MemoryEvidenceStore();
  const wallets = {} as Record<Role, ConnectedWallet>;
  const results: StepResult[] = [];
  let policyId = "";

  const gatewayFor = (role: Role) => new CardanoGateway(wallets[role], undefined, evidenceStore, network);

  const requiredSigners = (unsignedTx: string) =>
    (deserializeTx(unsignedTx).body().requiredSigners()?.values() ?? []).map((signer) => signer.toCbor().slice(-56));

  async function timed(prepare: () => Promise<PreparedTransaction>, gateway: CardanoGateway) {
    const started = performance.now();
    const prepared = await prepare();
    const built = performance.now();
    const outcome = await gateway.signAndSubmit(prepared);
    return { prepared, outcome, buildMs: Math.round(built - started), submitToConfirmMs: Math.round(performance.now() - built) };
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
  }, 120_000);

  it("uses four distinct signing keys", () => {
    expect(new Set(Object.values(wallets).map((wallet) => wallet.paymentKeyHash)).size).toBe(4);
  });

  it("creates the process: mints the thread token and locks the Draft datum", async () => {
    const gateway = gatewayFor("applicant");
    const roles = Object.fromEntries(Object.entries(wallets).map(([role, wallet]) => [role, wallet.address]));
    const { prepared, outcome, buildMs, submitToConfirmMs } = await timed(() => gateway.prepareCreateProcess(roles), gateway);
    const instance = outcome as ProcessInstance;
    expect(instance.currentState).toBe("draft");
    expect(instance.step).toBe(0);
    policyId = (await gateway.getProcessId())!;
    expect(policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(await gateway.getRoles()).toEqual(Object.fromEntries(Object.entries(wallets).map(([role, wallet]) => [role, wallet.paymentKeyHash])));
    results.push({ step: 0, label: prepared.label, role: "applicant", signerKeyHash: wallets.applicant.paymentKeyHash, requiredSigners: requiredSigners(prepared.unsignedTx), txHash: prepared.txHash,
      feeLovelace: prepared.feeLovelace, sizeBytes: prepared.sizeBytes, scripts: prepared.scripts, evidenceManifestHash: null, buildMs, submitToConfirmMs });
  }, 120_000);

  it("refuses a step signed by the wrong role's key before anything is built", async () => {
    const gateway = gatewayFor("reviewer"); // Submit document belongs to the applicant
    const instance = (await gateway.getInstance())!;
    await expect(gateway.prepareTask({ instanceId: instance.instanceId, taskId: "submit_document", role: "applicant",
      file: new File(["x"], "x.txt") })).rejects.toThrow(/must be signed by the applicant key/);
  }, 60_000);

  it("runs every task with its own role's key, including a revision loop, to Archived", async () => {
    for (const [index, item] of path.entries()) {
      const gateway = gatewayFor(item.role);
      const instance = (await gateway.getInstance())!;
      const file = item.evidence
        ? new File([`DevKit evidence for step ${index + 1} (${item.taskId}) at ${new Date().toISOString()}`], `step-${index + 1}.txt`, { type: "text/plain" })
        : undefined;
      const { prepared, outcome, buildMs, submitToConfirmMs } = await timed(
        () => gateway.prepareTask({ instanceId: instance.instanceId, taskId: item.taskId, role: item.role, file }), gateway);
      const record = outcome as ExecutionRecord;
      expect(record.step).toBe(index + 1);
      expect(record.txHash).toBe(prepared.txHash);
      expect(Boolean(record.evidenceManifestHash)).toBe(item.evidence);
      results.push({ step: index + 1, label: prepared.label, role: item.role, signerKeyHash: wallets[item.role].paymentKeyHash,
        requiredSigners: requiredSigners(prepared.unsignedTx), txHash: prepared.txHash, feeLovelace: prepared.feeLovelace, sizeBytes: prepared.sizeBytes, scripts: prepared.scripts,
        evidenceManifestHash: prepared.evidenceManifestHash, buildMs, submitToConfirmMs });
    }
    const final = gatewayFor("archivist");
    expect((await final.getInstance())?.currentState).toBe("archived");
    const history = await final.getHistory();
    expect(history.map((record) => record.txHash)).toEqual(results.map((result) => result.txHash));
    expect(await final.getWarnings()).toEqual([]);
  }, 600_000);

  it("binds every task transaction to its role's key, and each one is in a devnet block", async () => {
    for (const result of results.slice(1)) {
      expect(result.requiredSigners).toEqual([result.signerKeyHash]);
      const tx = await client.fetchTx(result.txHash);
      expect(tx?.block_height).toBeGreaterThan(0);
      expect(tx?.invalid ?? false).toBe(false);
    }
    expect(new Set(results.slice(1).map((result) => result.signerKeyHash)).size).toBe(4);
  }, 60_000);

  afterAll(() => {
    if (reportPath && results.length) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, JSON.stringify({ network: "yaci-devkit", storeUrl, policyId, finishedAt: new Date().toISOString(), steps: results }, null, 2));
    }
  });
});
