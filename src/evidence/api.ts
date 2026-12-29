import { DEFAULT_EVIDENCE_URL } from "./store";
import type { EvidenceCheck } from "./verify";

/** One transition as the process database holds it (GET /processes/<policyId>). */
export interface DbTransition {
  txHash: string;
  step: number;
  taskId: string;
  fromState?: string | null;
  toState?: string;
  role?: string;
  signers?: string[];
  feeLovelace?: string | null;
  blockHeight: number;
  blockTime: string;
  evidenceHash: string | null;
  evidence: { stored: boolean; status: "stored" | "confirmed" | "orphaned" | null; files: Array<{ fileName: string; fileHash: string; byteLength: number }> } | null;
  lastCheck: { result: EvidenceCheck["status"]; checkedAt: string } | null;
  /** Blocks from this transaction's block to the tip seen at the last sync, its own block included. */
  depth?: number | null;
  confirmation?: "included" | "confirmed" | "immutable" | "unknown";
}

export interface DbProcess {
  policyId: string;
  currentState: string;
  currentStep: number;
  syncedAt: string | null;
  warnings: string[];
  modelHash: string;
  model: { modelId: string; file: string | null; placeholder: boolean; problems: string[] } | null;
  transitions: DbTransition[];
  tipHeight?: number | null;
  securityParam?: number | null;
  orphaned?: Array<{ txHash: string; step: number; reason: "replaced" | "no_longer_on_chain"; replacedBy: string | null; orphanedAt: string }>;
}

/** One row of the dashboard (GET /processes): every process the database knows on a network. */
export interface DbProcessSummary {
  policyId: string;
  instanceId: string;
  currentState: string;
  currentStep: number;
  currentTxHash: string;
  /** finished: in an end state, deposit still locked. closed: token burned, deposit returned. cancelled: the same, but before an end state. */
  status: "active" | "finished" | "closed" | "cancelled";
  /** False for processes of the first contract version, which has no closing step. */
  closable: boolean;
  /** Which of our validators the process id was derived from. Null until the next sync. */
  validator: "v1" | "v2" | "unknown" | null;
  updatedAt: string;
  syncedAt: string | null;
  roles: Record<string, string>;
  model: { modelId: string; placeholder: boolean } | null;
  startedAt: string | null;
  lastActivity: string | null;
  orphaned: number;
  feesLovelace: string | null;
  evidence: { commitments: number; verified: number; failed: number };
}

export interface SyncResult {
  transitions: number;
  manifestsConfirmed: number;
  warnings: string[];
}

export interface IntegrityReport {
  validator: "v1" | "v2" | "unknown";
  commitments: number;
  verified: number;
  failed: number;
  results: Array<{ step: number; taskId: string; status: string; detail: string }>;
}

/** Thrown when the evidence server runs without DATABASE_URL (HTTP 501). */
export class DatabaseDisabledError extends Error {}

/** Client for the database routes of evidence-server/server.mjs. */
export class ProcessDatabaseApi {
  constructor(private readonly baseUrl = DEFAULT_EVIDENCE_URL) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/${path}`, { cache: "no-store", ...init });
    } catch {
      throw new Error(`The evidence server at ${this.baseUrl} is not reachable.`);
    }
    const body = await response.json().catch(() => null) as (T & { error?: string }) | null;
    if (response.status === 501) throw new DatabaseDisabledError(body?.error ?? "The process database is not enabled.");
    if (!response.ok) throw new Error(body?.error ?? `Evidence server request failed (${response.status}).`);
    return body as T;
  }

  /** Server re-reads the process from the chain (Koios on preview, Yaci Store on devkit) and writes it to PostgreSQL. */
  sync(policyId: string, network = "preview") {
    return this.request<SyncResult>(`processes/${policyId}/sync?network=${network}`, { method: "POST" });
  }

  /** Every process the database knows on this network (dashboard). */
  async listProcesses(network = "preview") {
    return (await this.request<{ processes: DbProcessSummary[] }>(`processes?network=${network}`)).processes;
  }

  getProcess(policyId: string, network = "preview") {
    return this.request<DbProcess>(`processes/${policyId}?network=${network}`);
  }

  /** Server-side integrity check: fresh chain read, database comparison, re-hash of every file; results are logged. */
  check(policyId: string, network = "preview") {
    return this.request<IntegrityReport>(`processes/${policyId}/check?network=${network}`, { method: "POST" });
  }

  /** Logs a browser-side integrity check. Checks without an on-chain hash are not logged. */
  async recordVerification(txHash: string, check: EvidenceCheck, network = "preview") {
    if (!/^[0-9a-f]{64}$/.test(check.onChainHash)) return null;
    return this.request<{ runId: number }>(`verifications?network=${network}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        txHash,
        onChainHash: check.onChainHash,
        recomputedManifestHash: check.manifestHash ?? null,
        recomputedFileHash: check.fileHash ?? null,
        result: check.status,
        source: check.onChainSource,
        checkedBy: "browser",
      }),
    });
  }
}
