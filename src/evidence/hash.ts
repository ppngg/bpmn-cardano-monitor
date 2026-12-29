import type { EvidenceFile, EvidenceManifest, EvidenceManifestV2, Role, TaskId } from "../domain/types";

const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function sha256(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  const digestInput = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", digestInput)));
}

const canonicalFile = (file: EvidenceFile) =>
  ({ fileHash: file.fileHash, fileName: file.fileName, fileSize: file.fileSize, mediaType: file.mediaType });

// The manifest has a fixed schema; explicit key ordering makes its commitment deterministic.
export function canonicalizeManifest(manifest: EvidenceManifest): string {
  const binding = {
    processInstanceId: manifest.processInstanceId,
    schemaVersion: manifest.schemaVersion,
    stepNumber: manifest.stepNumber,
    submittedBy: manifest.submittedBy,
    taskId: manifest.taskId,
  };
  return JSON.stringify(manifest.schemaVersion === 1
    ? { createdAt: manifest.createdAt, ...canonicalFile(manifest), ...binding }
    : { createdAt: manifest.createdAt, files: manifest.files.map(canonicalFile), ...binding });
}

/** The files a manifest of either version binds, in manifest order. */
export function manifestFiles(manifest: EvidenceManifest): EvidenceFile[] {
  return manifest.schemaVersion === 1 ? [canonicalFile(manifest)] : manifest.files;
}

/** One commitment for all files of a step: the chain stores the same 32 bytes for one file or many. */
export async function createEvidenceManifest(input: {
  files: File[];
  processInstanceId: string;
  stepNumber: number;
  taskId: TaskId;
  submittedBy: Role;
  createdAt?: string;
}): Promise<{ manifest: EvidenceManifestV2; manifestHash: string }> {
  if (!input.files.length) throw new Error("Choose at least one evidence file.");
  const files = await Promise.all(input.files.map(async (file): Promise<EvidenceFile> => ({
    fileHash: await sha256(await file.arrayBuffer()),
    fileName: file.name,
    fileSize: file.size,
    mediaType: file.type || "application/octet-stream",
  })));
  const repeated = files.find((file, index) => files.findIndex((other) => other.fileHash === file.fileHash) !== index);
  if (repeated) throw new Error(`${repeated.fileName} has the same content as another chosen file.`);
  const manifest: EvidenceManifestV2 = {
    schemaVersion: 2,
    processInstanceId: input.processInstanceId,
    stepNumber: input.stepNumber,
    taskId: input.taskId,
    files,
    createdAt: input.createdAt ?? new Date().toISOString(),
    submittedBy: input.submittedBy,
  };
  return { manifest, manifestHash: await sha256(canonicalizeManifest(manifest)) };
}
