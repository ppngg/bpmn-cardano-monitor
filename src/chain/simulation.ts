import { PROCESS_MODEL_HASH, PROCESS_MODEL_ID, getTransition } from "../domain/process";
import type { ExecuteTaskCommand, ExecutionRecord, ProcessInstance, RoleAssignments } from "../domain/types";
import { buildArchiveRecord } from "../evidence/archive";
import { checkRecord } from "../evidence/check-record";
import { createEvidenceManifest, sha256 } from "../evidence/hash";
import { HttpEvidenceStore, type EvidenceStore } from "../evidence/store";
import type { EvidenceCommitment, ProcessGateway } from "./gateway";

const INSTANCE_KEY = "bpmn-cardano-monitor.instance";
const HISTORY_KEY = "bpmn-cardano-monitor.history";

function randomId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function readJson<T>(key: string): T | null {
  const value = localStorage.getItem(key);
  return value ? (JSON.parse(value) as T) : null;
}

export class SimulationGateway implements ProcessGateway {
  constructor(readonly evidenceStore: EvidenceStore = new HttpEvidenceStore()) {}

  async createProcess(role: "applicant", _roles?: RoleAssignments): Promise<ProcessInstance> {
    const existing = await this.getInstance();
    if (existing) throw new Error("Reset the demonstration before creating another process.");
    const now = new Date().toISOString();
    const txHash = await sha256(randomId("create"));
    const instance: ProcessInstance = {
      instanceId: randomId("PROC").slice(0, 18),
      modelId: PROCESS_MODEL_ID,
      modelHash: PROCESS_MODEL_HASH,
      currentState: "draft",
      step: 0,
      latestEvidenceHash: null,
      latestTxHash: txHash,
    };
    const record: ExecutionRecord = {
      txHash,
      instanceId: instance.instanceId,
      step: 0,
      taskId: "create_process",
      taskLabel: "Create process",
      fromState: null,
      toState: "draft",
      role,
      evidenceManifestHash: null,
      evidenceManifest: null,
      submittedAt: now,
      confirmedAt: now,
      status: "confirmed",
    };
    localStorage.setItem(INSTANCE_KEY, JSON.stringify(instance));
    localStorage.setItem(HISTORY_KEY, JSON.stringify([record]));
    return instance;
  }

  async executeTask(command: ExecuteTaskCommand): Promise<ExecutionRecord> {
    const instance = await this.getInstance();
    if (!instance || instance.instanceId !== command.instanceId) throw new Error("Process instance was not found.");
    const transition = getTransition(instance.currentState, command.taskId);
    if (transition.role !== command.role) throw new Error(`${transition.label} requires the ${transition.role} role.`);
    const files = [...(command.files ?? [])];
    if (command.taskId === "archive_document") {
      const history = await this.getHistory();
      files.unshift(await buildArchiveRecord({ processId: "simulation", instanceId: instance.instanceId, modelHash: instance.modelHash,
        createdAt: new Date().toISOString(), records: history, check: (record) => checkRecord(this, record, history) }));
    }
    if (transition.evidenceRequired && !files.length) throw new Error(`${transition.label} requires an evidence file.`);

    const submittedAt = new Date().toISOString();
    const evidence = files.length
      ? await createEvidenceManifest({ files, processInstanceId: instance.instanceId, stepNumber: instance.step + 1, taskId: command.taskId, submittedBy: command.role, createdAt: submittedAt })
      : null;
    // Store evidence before committing, so the ledger never points at evidence that was never kept.
    if (evidence) await this.evidenceStore.putEvidence({ files, ...evidence });
    const txHash = await sha256(`${instance.latestTxHash}:${command.taskId}:${evidence?.manifestHash ?? "no-evidence"}`);
    const record: ExecutionRecord = {
      txHash,
      instanceId: instance.instanceId,
      step: instance.step + 1,
      taskId: command.taskId,
      taskLabel: transition.label,
      fromState: instance.currentState,
      toState: transition.to,
      role: command.role,
      signers: transition.signers,
      evidenceManifestHash: evidence?.manifestHash ?? null,
      evidenceManifest: evidence?.manifest ?? null,
      submittedAt,
      confirmedAt: new Date().toISOString(),
      status: "confirmed",
    };
    const next: ProcessInstance = { ...instance, currentState: transition.to, step: record.step, latestEvidenceHash: record.evidenceManifestHash, latestTxHash: txHash };
    const history = await this.getHistory();
    localStorage.setItem(INSTANCE_KEY, JSON.stringify(next));
    localStorage.setItem(HISTORY_KEY, JSON.stringify([...history, record]));
    return record;
  }

  async getInstance() { return readJson<ProcessInstance>(INSTANCE_KEY); }
  async getHistory() { return readJson<ExecutionRecord[]>(HISTORY_KEY) ?? []; }
  async getEvidenceCommitment(record: ExecutionRecord): Promise<EvidenceCommitment> {
    return { hash: record.evidenceManifestHash, source: "simulated ledger in browser storage" };
  }
  async reset() { localStorage.removeItem(INSTANCE_KEY); localStorage.removeItem(HISTORY_KEY); }
}
