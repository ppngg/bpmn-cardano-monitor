/**
 * Full process lifecycle on a running Yaci DevKit devnet (real cardano-node, real ledger rules).
 * Skipped in `npm test`; run it with `npm run devkit:test` while the devnet runs (see md-files/DEVKIT_RUN.md).
 *
 * Four processes: approved after a revision, rejected, withdrawn, and cancelled while under review. The
 * first three are closed at the end.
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
import { connectDevkitWallet } from "../cardano/devkit-wallet";
import { fundFromDevnet } from "./devkit-faucet";
import { MemoryCoordination } from "../evidence/coordination";
import { MemoryEvidenceStore } from "../evidence/store";
import type { ConnectedWallet } from "../cardano/wallet";
import type { ExecutionRecord, ProcessInstance, ProcessState, Role, TaskId } from "../domain/types";

// `npm run devkit:test` turns this on with the DevKit's default ports; plain `npm test` skips it.
const viaScript = process.env.npm_lifecycle_event === "devkit:test";
const storeUrl = process.env.YACI_STORE_URL ?? (viaScript ? "http://localhost:8080/api/v1" : undefined);
const adminUrl = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
const reportPath = process.env.DEVKIT_REPORT
  ?? (viaScript ? `devkit-runs/devkit-run-${new Date().toISOString().replace(/[:.]/g, "-")}.json` : undefined);

interface StepResult {
  step: number;
  label: string;
  /** Who signed, first signer first. */
  signers: Role[];
  signerKeyHashes: string[];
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

interface Item { taskId: TaskId; signers: Role[]; files: number }
const submit: Item = { taskId: "submit_document", signers: ["applicant"], files: 3 };
const review: Item = { taskId: "start_review", signers: ["reviewer"], files: 0 };
const revise: Item = { taskId: "request_revision", signers: ["reviewer"], files: 1 };
const paths: Array<{ name: string; end: ProcessState; path: Item[]; cancel?: boolean }> = [
  { name: "approval with a revision loop", end: "archived", path: [submit, review, revise, { taskId: "resubmit_document", signers: ["applicant"], files: 2 }, review,
    { taskId: "approve_document", signers: ["reviewer", "manager"], files: 1 }, { taskId: "archive_document", signers: ["archivist", "manager"], files: 0 }] },
  { name: "rejection", end: "rejected", path: [submit, review, { taskId: "reject_document", signers: ["reviewer", "manager"], files: 1 }] },
  { name: "withdrawal", end: "withdrawn", path: [submit, review, revise, { taskId: "withdraw_document", signers: ["applicant"], files: 0 }] },
  { name: "cancellation", end: "under_review", path: [submit, review], cancel: true },
];

describe.skipIf(!storeUrl)("Yaci DevKit lifecycle (live devnet)", () => {
  const client = new YaciDevkitClient(storeUrl, adminUrl);
  const network = devkitNetwork(client);
  const evidenceStore = new MemoryEvidenceStore();
  const wallets = {} as Record<Role, ConnectedWallet>;
  const coordination = new MemoryCoordination();
  const runs: Array<{ name: string; policyId: string; steps: StepResult[] }> = [];

  const gatewayFor = (role: Role) => new CardanoGateway(wallets[role], undefined, evidenceStore, network, coordination);

  const requiredSigners = (unsignedTx: string) =>
    (deserializeTx(unsignedTx).body().requiredSigners()?.values() ?? []).map((signer) => signer.toCbor().slice(-56));

  /** Prepares, signs (twice for a two-person task), submits and waits, and records what was measured. */
  async function step(steps: StepResult[], signers: Role[], prepare: (gateway: CardanoGateway) => Promise<PreparedTransaction>) {
    const started = performance.now();
    const gateway = gatewayFor(signers[0]);
    const prepared = await prepare(gateway);
    const built = performance.now();
    let outcome = await gateway.signAndSubmit(prepared);
    for (const role of signers.slice(1)) {
      expect(outcome).toMatchObject({ awaiting: [role], txHash: prepared.txHash });
      const second = gatewayFor(role);
      outcome = await second.signAndSubmit(await second.prepareCoSign((await second.getPendingSignature())!));
    }
    steps.push({ step: steps.length, label: prepared.label, signers, signerKeyHashes: signers.map((role) => wallets[role].paymentKeyHash),
      requiredSigners: requiredSigners(prepared.unsignedTx), txHash: prepared.txHash, feeLovelace: prepared.feeLovelace, sizeBytes: prepared.sizeBytes,
      scripts: prepared.scripts, evidenceManifestHash: prepared.evidenceManifestHash, buildMs: Math.round(built - started), submitToConfirmMs: Math.round(performance.now() - built) });
    return outcome as ProcessInstance | ExecutionRecord;
  }

  beforeAll(async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    });
    for (const role of ["applicant", "reviewer", "manager", "archivist"] as Role[]) wallets[role] = await connectDevkitWallet(role, network.fetcher);
    await fundFromDevnet(Object.values(wallets).map((wallet) => wallet.address), network.fetcher, 100);
  }, 120_000);

  it("uses four distinct signing keys", () => {
    expect(new Set(Object.values(wallets).map((wallet) => wallet.paymentKeyHash)).size).toBe(4);
  });

  for (const { name, end, path, cancel } of paths) {
    it(`runs one process per path, each step with its own role's key, and closes it: ${name}`, async () => {
      const steps: StepResult[] = [];
      await gatewayFor("applicant").reset();
      const roles = Object.fromEntries(Object.entries(wallets).map(([role, wallet]) => [role, wallet.address]));
      const instance = await step(steps, ["applicant"], (gateway) => gateway.prepareCreateProcess(roles)) as ProcessInstance;
      expect(instance).toMatchObject({ currentState: "draft", step: 0 });
      const policyId = (await gatewayFor("applicant").getProcessId())!;
      runs.push({ name, policyId, steps });
      expect(await gatewayFor("applicant").getRoles()).toEqual(Object.fromEntries(Object.entries(wallets).map(([role, wallet]) => [role, wallet.paymentKeyHash])));
      // The app refuses the wrong account before anything is built.
      await expect(gatewayFor("reviewer").prepareTask({ instanceId: instance.instanceId, taskId: "submit_document", role: "applicant",
        files: [new File(["x"], "x.txt")] })).rejects.toThrow(/must be signed by the applicant key/);

      for (const [index, item] of path.entries()) {
        const files = Array.from({ length: item.files }, (_, i) =>
          new File([`DevKit evidence ${i + 1} for step ${index + 1} (${item.taskId}) at ${new Date().toISOString()}`], `step-${index + 1}-${i + 1}.txt`, { type: "text/plain" }));
        const record = await step(steps, item.signers, (gateway) => gateway.prepareTask({ instanceId: instance.instanceId, taskId: item.taskId, role: item.signers[0], files })) as ExecutionRecord;
        expect(record).toMatchObject({ step: index + 1, taskId: item.taskId, signers: item.signers, txHash: steps.at(-1)!.txHash });
        expect(Boolean(record.evidenceManifestHash)).toBe(item.files > 0 || item.taskId === "archive_document");
      }
      expect((await gatewayFor("manager").getInstance())?.currentState).toBe(end);
      const closed = await step(steps, cancel ? ["applicant", "manager"] : ["applicant"], (gateway) => (cancel ? gateway.prepareCancel() : gateway.prepareClose())) as ProcessInstance;
      expect(closed).toMatchObject({ currentState: end, closedTxHash: steps.at(-1)!.txHash });

      const reader = gatewayFor("archivist");
      expect((await reader.getHistory()).map((record) => record.txHash)).toEqual(steps.map((item) => item.txHash));
      expect(await reader.getWarnings()).toEqual([]);
      for (const result of steps) {
        expect([...result.requiredSigners].sort()).toEqual([...result.signerKeyHashes].sort());
        const tx = await client.fetchTx(result.txHash);
        expect(tx?.block_height).toBeGreaterThan(0);
        expect(tx?.invalid ?? false).toBe(false);
      }
    }, 300_000);
  }

  afterAll(() => {
    if (reportPath && runs.length) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, JSON.stringify({ network: "yaci-devkit", storeUrl, finishedAt: new Date().toISOString(), runs, timings: coordination.timings }, null, 2));
    }
  });
});
