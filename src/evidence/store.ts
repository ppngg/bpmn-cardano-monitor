import type { EvidenceManifest } from "../domain/types";
import { canonicalizeManifest, manifestFiles } from "./hash";

/**
 * Off-chain home for evidence files and their manifests. The chain holds only the manifest hash.
 *
 * Objects are content-addressed by SHA-256: manifests by the manifest hash committed on-chain,
 * files by the hashes the manifest lists. Nothing a store returns is trusted; callers re-hash it
 * (see `verifyStoredEvidence` and `CardanoGateway.attachEvidence`).
 */
export interface EvidenceStore {
  readonly label: string;
  /** Stores the files (in manifest order) and their canonical manifest. Gateways call this before signing a transaction. */
  putEvidence(input: { files: Blob[]; manifest: EvidenceManifest; manifestHash: string }): Promise<void>;
  /** Raw manifest bytes exactly as hashed for the on-chain commitment, or null if absent. */
  getManifestBytes(manifestHash: string): Promise<Uint8Array | null>;
  getFile(fileHash: string): Promise<Blob | null>;
}

export class EvidenceStoreUnavailableError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Parsed manifest from a store, or null if absent or unreadable. The caller must still re-hash it. */
export async function getManifest(store: EvidenceStore, manifestHash: string): Promise<EvidenceManifest | null> {
  const bytes = await store.getManifestBytes(manifestHash);
  if (!bytes) return null;
  try { return JSON.parse(decoder.decode(bytes)) as EvidenceManifest; } catch { return null; }
}

export const DEFAULT_EVIDENCE_URL: string =
  (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_EVIDENCE_URL ?? "http://127.0.0.1:8787";

/** Client for `evidence-server/server.mjs` (or anything serving the same content-addressed routes). */
export class HttpEvidenceStore implements EvidenceStore {
  readonly label: string;

  constructor(private readonly baseUrl = DEFAULT_EVIDENCE_URL) {
    this.label = `evidence server ${baseUrl}`;
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl.replace(/\/$/, "")}/${path}`, init);
    } catch {
      throw new EvidenceStoreUnavailableError(`The evidence server at ${this.baseUrl} is not reachable. Start it with "npm run evidence:server".`);
    }
  }

  private async put(path: string, body: Blob | Uint8Array, contentType: string) {
    const response = await this.request(path, { method: "PUT", headers: { "Content-Type": contentType }, body: body as BodyInit });
    if (!response.ok) {
      const detail = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(`Evidence upload failed (${response.status}): ${detail?.error ?? response.statusText}`);
    }
  }

  async putEvidence({ files, manifest, manifestHash }: { files: Blob[]; manifest: EvidenceManifest; manifestHash: string }) {
    for (const [index, entry] of manifestFiles(manifest).entries()) {
      await this.put(`blobs/${entry.fileHash}`, files[index], "application/octet-stream");
    }
    // Store the canonical bytes, not a re-serialisation, so the stored manifest hashes to the commitment.
    await this.put(`manifests/${manifestHash}`, encoder.encode(canonicalizeManifest(manifest)), "application/json");
  }

  private async get(path: string): Promise<Response | null> {
    // Always re-download: a cached copy would hide tampering in the store.
    const response = await this.request(path, { cache: "no-store" });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Evidence download failed (${response.status}).`);
    return response;
  }

  async getManifestBytes(manifestHash: string) {
    const response = await this.get(`manifests/${manifestHash}`);
    return response ? new Uint8Array(await response.arrayBuffer()) : null;
  }

  async getFile(fileHash: string) {
    const response = await this.get(`blobs/${fileHash}`);
    return response ? await response.blob() : null;
  }
}

const KEY_PREFIX = "bpmn-cardano-monitor.evidence.";

/**
 * This browser's local storage. Keeps manifests only (files are too large for local storage),
 * so verification here reports "file missing". Useful when no evidence server is running.
 */
export class LocalEvidenceStore implements EvidenceStore {
  readonly label = "browser local storage";

  async putEvidence({ manifest, manifestHash }: { files: Blob[]; manifest: EvidenceManifest; manifestHash: string }) {
    localStorage.setItem(`${KEY_PREFIX}${manifestHash}`, canonicalizeManifest(manifest));
  }

  async getManifestBytes(manifestHash: string) {
    const stored = localStorage.getItem(`${KEY_PREFIX}${manifestHash}`);
    return stored === null ? null : encoder.encode(stored);
  }

  async getFile() { return null; }
}

/** In-memory store for tests. */
export class MemoryEvidenceStore implements EvidenceStore {
  readonly label = "in-memory evidence store";
  readonly manifests = new Map<string, Uint8Array>();
  readonly files = new Map<string, Blob>();

  async putEvidence({ files, manifest, manifestHash }: { files: Blob[]; manifest: EvidenceManifest; manifestHash: string }) {
    manifestFiles(manifest).forEach((entry, index) => this.files.set(entry.fileHash, files[index]));
    this.manifests.set(manifestHash, encoder.encode(canonicalizeManifest(manifest)));
  }

  async getManifestBytes(manifestHash: string) { return this.manifests.get(manifestHash) ?? null; }
  async getFile(fileHash: string) { return this.files.get(fileHash) ?? null; }
}
