import type { EvidenceManifest, Role, TaskId } from "../domain/types";

const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function sha256(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  const digestInput = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", digestInput)));
}

// The manifest has a fixed schema; explicit key ordering makes its commitment deterministic.
export function canonicalizeManifest(manifest: EvidenceManifest): string {
  return JSON.stringify({
    createdAt: manifest.createdAt,
    fileHash: manifest.fileHash,
    fileName: manifest.fileName,
    fileSize: manifest.fileSize,
    mediaType: manifest.mediaType,
    processInstanceId: manifest.processInstanceId,
    schemaVersion: manifest.schemaVersion,
    stepNumber: manifest.stepNumber,
    submittedBy: manifest.submittedBy,
    taskId: manifest.taskId,
  });
}

export async function createEvidenceManifest(input: {
  file: File;
  processInstanceId: string;
  stepNumber: number;
  taskId: TaskId;
  submittedBy: Role;
  createdAt?: string;
}): Promise<{ manifest: EvidenceManifest; manifestHash: string }> {
  const manifest: EvidenceManifest = {
    schemaVersion: 1,
    processInstanceId: input.processInstanceId,
    stepNumber: input.stepNumber,
    taskId: input.taskId,
    fileName: input.file.name,
    mediaType: input.file.type || "application/octet-stream",
    fileSize: input.file.size,
    fileHash: await sha256(await input.file.arrayBuffer()),
    createdAt: input.createdAt ?? new Date().toISOString(),
    submittedBy: input.submittedBy,
  };

  return { manifest, manifestHash: await sha256(canonicalizeManifest(manifest)) };
}

export async function verifyEvidence(file: Blob, manifest: EvidenceManifest, expectedManifestHash: string) {
  const fileHash = await sha256(await file.arrayBuffer());
  const manifestHash = await sha256(canonicalizeManifest(manifest));
  return { fileHash, manifestHash, fileMatches: fileHash === manifest.fileHash, commitmentMatches: manifestHash === expectedManifestHash };
}
