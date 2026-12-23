import { transitions } from "../domain/process";
import type { EvidenceManifest, TaskId } from "../domain/types";
import { canonicalizeManifest, sha256, verifyEvidence } from "./hash";
import { EvidenceStoreUnavailableError, type EvidenceStore } from "./store";

export type EvidenceCheckStatus =
  | "verified"
  | "store_unavailable"
  | "manifest_missing"
  | "manifest_mismatch"
  | "manifest_invalid"
  | "binding_mismatch"
  | "file_missing"
  | "file_mismatch"
  | "error";

export interface EvidenceCheck {
  status: EvidenceCheckStatus;
  /** One sentence for the UI. */
  summary: string;
  onChainHash: string;
  /** Where the on-chain value came from, e.g. "Preview tx output datum". */
  onChainSource: string;
  manifestHash?: string;
  manifest?: EvidenceManifest;
  expectedFileHash?: string;
  fileHash?: string;
  /** Object URL of the downloaded file, for "open evidence". Caller revokes it. */
  fileUrl?: string;
  checkedAt: string;
}

const decoder = new TextDecoder();

/**
 * Fetches the manifest and file committed by `onChainHash`, re-hashes both locally and reports
 * whether they still match. Nothing returned by the store is trusted.
 */
export async function verifyStoredEvidence(input: {
  store: EvidenceStore;
  onChainHash: string;
  onChainSource: string;
  expected?: { instanceId: string; step: number; taskId: TaskId | "create_process" };
}): Promise<EvidenceCheck> {
  const { store, onChainHash, onChainSource, expected } = input;
  const base = { onChainHash, onChainSource, checkedAt: new Date().toISOString() };
  const fail = (status: EvidenceCheckStatus, summary: string, extra: Partial<EvidenceCheck> = {}): EvidenceCheck =>
    ({ ...base, ...extra, status, summary });

  try {
    const manifestBytes = await store.getManifestBytes(onChainHash);
    if (!manifestBytes) return fail("manifest_missing", `No manifest with the on-chain hash is held by the ${store.label}.`);

    const manifestHash = await sha256(manifestBytes);
    if (manifestHash !== onChainHash) {
      return fail("manifest_mismatch", "The stored manifest does not hash to the on-chain commitment.", { manifestHash });
    }

    let manifest: EvidenceManifest;
    const text = decoder.decode(manifestBytes);
    try { manifest = JSON.parse(text) as EvidenceManifest; } catch {
      return fail("manifest_invalid", "The stored manifest is not valid JSON.", { manifestHash });
    }
    if (manifest.schemaVersion !== 1 || canonicalizeManifest(manifest) !== text) {
      return fail("manifest_invalid", "The stored manifest is not a canonical v1 manifest.", { manifestHash, manifest });
    }
    if (expected && (manifest.processInstanceId !== expected.instanceId || manifest.stepNumber !== expected.step || manifest.taskId !== expected.taskId)) {
      return fail("binding_mismatch", `The manifest is bound to ${manifest.taskId} step ${manifest.stepNumber}, not this history record.`, { manifestHash, manifest });
    }
    const taskRole = transitions.find((transition) => transition.taskId === manifest.taskId)?.role;
    if (manifest.submittedBy !== taskRole) {
      return fail("binding_mismatch", `The manifest names ${manifest.submittedBy} as submitter, but ${manifest.taskId} is a task of the ${taskRole ?? "unknown"} role.`, { manifestHash, manifest });
    }

    const file = await store.getFile(manifest.fileHash);
    if (!file) return fail("file_missing", `The manifest is intact but the evidence file is missing from the ${store.label}.`, { manifestHash, manifest, expectedFileHash: manifest.fileHash });

    const result = await verifyEvidence(file, manifest, onChainHash);
    const extra = { manifestHash, manifest, expectedFileHash: manifest.fileHash, fileHash: result.fileHash };
    if (!result.fileMatches || file.size !== manifest.fileSize) {
      return fail("file_mismatch", "The stored file no longer matches the hash in its manifest.", extra);
    }
    if (!result.commitmentMatches) return fail("manifest_mismatch", "The manifest does not hash to the on-chain commitment.", extra);

    const typed = file.type ? file : new Blob([file], { type: manifest.mediaType });
    return {
      ...base,
      ...extra,
      status: "verified",
      summary: `File and manifest match the on-chain commitment (${onChainSource}).`,
      fileUrl: typeof URL.createObjectURL === "function" ? URL.createObjectURL(typed) : undefined,
    };
  } catch (error) {
    if (error instanceof EvidenceStoreUnavailableError) return fail("store_unavailable", error.message);
    return fail("error", error instanceof Error ? error.message : "Verification failed.");
  }
}
