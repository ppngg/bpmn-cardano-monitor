import { transitionsOf } from "../domain/process";
import type { EvidenceFile, EvidenceManifest, TaskId } from "../domain/types";
import { canonicalizeManifest, manifestFiles, sha256 } from "./hash";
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
  | "archive_record_mismatch"
  | "error";

/** One file of the manifest after it was downloaded and re-hashed. */
export interface CheckedFile extends EvidenceFile {
  status: "verified" | "missing" | "altered";
  /** Hash of the bytes the store returned. */
  actualHash?: string;
  blob?: Blob;
}

export interface EvidenceCheck {
  status: EvidenceCheckStatus;
  /** One sentence for the UI. */
  summary: string;
  onChainHash: string;
  /** Where the on-chain value came from, e.g. "Preview tx output datum". */
  onChainSource: string;
  manifestHash?: string;
  manifest?: EvidenceManifest;
  /** Every file the manifest lists, in manifest order. */
  files?: CheckedFile[];
  /** Recomputed hash of the altered file, or of the only file. */
  fileHash?: string;
  checkedAt: string;
}

const decoder = new TextDecoder();

function isCanonical(manifest: EvidenceManifest, text: string): boolean {
  try {
    return (manifest.schemaVersion === 1 || (manifest.schemaVersion === 2 && manifest.files.length > 0))
      && canonicalizeManifest(manifest) === text;
  } catch { return false; }
}

/**
 * Fetches the manifest and files committed by `onChainHash`, re-hashes both locally and reports
 * whether they still match. Nothing returned by the store is trusted.
 */
export async function verifyStoredEvidence(input: {
  store: EvidenceStore;
  onChainHash: string;
  onChainSource: string;
  expected?: { instanceId: string; step: number; taskId: TaskId | "create_process" | "close_process" | "cancel_process" };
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
    if (!isCanonical(manifest, text)) {
      return fail("manifest_invalid", "The stored manifest is not a canonical manifest.", { manifestHash });
    }
    if (expected && (manifest.processInstanceId !== expected.instanceId || manifest.stepNumber !== expected.step || manifest.taskId !== expected.taskId)) {
      return fail("binding_mismatch", `The manifest is bound to ${manifest.taskId} step ${manifest.stepNumber}, not this history record.`, { manifestHash, manifest });
    }
    const taskRole = transitionsOf(manifest.schemaVersion).find((transition) => transition.taskId === manifest.taskId)?.role;
    if (manifest.submittedBy !== taskRole) {
      return fail("binding_mismatch", `The manifest names ${manifest.submittedBy} as submitter, but ${manifest.taskId} is a task of the ${taskRole ?? "unknown"} role.`, { manifestHash, manifest });
    }

    const files = await Promise.all(manifestFiles(manifest).map(async (entry): Promise<CheckedFile> => {
      const blob = await store.getFile(entry.fileHash);
      if (!blob) return { ...entry, status: "missing" };
      const actualHash = await sha256(await blob.arrayBuffer());
      if (actualHash !== entry.fileHash || blob.size !== entry.fileSize) return { ...entry, status: "altered", actualHash };
      return { ...entry, status: "verified", actualHash, blob: new Blob([blob], { type: entry.mediaType }) };
    }));
    const altered = files.filter((file) => file.status === "altered");
    const missing = files.filter((file) => file.status === "missing");
    const extra = { manifestHash, manifest, files, fileHash: (altered[0] ?? (files.length === 1 ? files[0] : undefined))?.actualHash };
    const names = (list: CheckedFile[]) => list.map((file) => file.fileName).join(", ");
    if (altered.length) return fail("file_mismatch", `No longer matching the hash in the manifest: ${names(altered)}.`, extra);
    if (missing.length) return fail("file_missing", `The manifest is intact but the ${store.label} does not hold: ${names(missing)}.`, extra);
    return {
      ...base,
      ...extra,
      status: "verified",
      summary: `${files.length === 1 ? "File" : `All ${files.length} files`} and manifest match the on-chain commitment (${onChainSource}).`,
    };
  } catch (error) {
    if (error instanceof EvidenceStoreUnavailableError) return fail("store_unavailable", error.message);
    return fail("error", error instanceof Error ? error.message : "Verification failed.");
  }
}
