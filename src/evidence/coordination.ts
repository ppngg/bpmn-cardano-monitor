import type { TaskId } from "../domain/types";
import { DEFAULT_EVIDENCE_URL, EvidenceStoreUnavailableError } from "./store";

/**
 * A transaction that needs two signatures, signed by the first person only. The evidence server
 * keeps it until the second person signs. It holds no keys, and changing the transaction would
 * break the first signature, so the server can lose it but not alter it.
 */
export interface PendingSignature {
  network: string;
  processId: string;
  step: number;
  taskId: TaskId | "cancel_process";
  txHash: string;
  /** The transaction with the first signature, as CBOR hex. */
  txCbor: string;
  firstSigner: string;
  evidenceManifestHash: string | null;
  signedAt: string;
}

/** Times of one transaction on this computer's clock; block times are added from the chain later. */
export interface TransactionTiming {
  network: string;
  processId: string | null;
  label: string;
  step: number;
  txHash: string;
  /** Two-person tasks only: when the first signature was stored for the second person. */
  firstSignedAt?: string;
  /** When the node accepted the transaction. */
  submittedAt: string;
  /** When the DApp learned that it is in a block. */
  seenInBlockAt: string;
  /** When the DApp showed the new state. */
  visibleAt: string;
}

export interface Coordination {
  getPending(network: string, processId: string): Promise<PendingSignature | null>;
  putPending(pending: PendingSignature): Promise<void>;
  deletePending(network: string, processId: string): Promise<void>;
  recordTiming(timing: TransactionTiming): Promise<void>;
}

/** Client for the `/pending` and `/timings` routes of evidence-server/server.mjs. */
export class HttpCoordination implements Coordination {
  constructor(private readonly baseUrl = DEFAULT_EVIDENCE_URL) {}

  private async request(path: string, method: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/${path}`, {
        method, cache: "no-store",
        ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch {
      throw new EvidenceStoreUnavailableError(`The evidence server at ${this.baseUrl} is not reachable. Start it with "npm run evidence:server".`);
    }
    if (!response.ok && response.status !== 404) {
      const detail = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(detail?.error ?? `The evidence server refused the request (${response.status}).`);
    }
    return response;
  }

  async getPending(network: string, processId: string) {
    const response = await this.request(`pending/${network}/${processId}`, "GET");
    return response.status === 404 ? null : await response.json() as PendingSignature;
  }
  async putPending(pending: PendingSignature) { await this.request(`pending/${pending.network}/${pending.processId}`, "PUT", pending); }
  async deletePending(network: string, processId: string) { await this.request(`pending/${network}/${processId}`, "DELETE"); }
  async recordTiming(timing: TransactionTiming) { await this.request("timings", "POST", timing); }
}

/** In-memory version for tests. */
export class MemoryCoordination implements Coordination {
  readonly pending = new Map<string, PendingSignature>();
  readonly timings: TransactionTiming[] = [];
  async getPending(network: string, processId: string) { return this.pending.get(`${network}/${processId}`) ?? null; }
  async putPending(pending: PendingSignature) { this.pending.set(`${pending.network}/${pending.processId}`, pending); }
  async deletePending(network: string, processId: string) { this.pending.delete(`${network}/${processId}`); }
  async recordTiming(timing: TransactionTiming) { this.timings.push(timing); }
}
