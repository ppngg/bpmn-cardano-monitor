// Canonical evidence manifest form; must match src/evidence/hash.ts canonicalizeManifest.
// Test vectors: test-vectors/evidence-manifest-v1.json (spec in test-vectors/README.md).
import definition from "../src/domain/transitions.json" with { type: "json" };

export const MANIFEST_KEYS = ["createdAt", "fileHash", "fileName", "fileSize", "mediaType", "processInstanceId",
  "schemaVersion", "stepNumber", "submittedBy", "taskId"];

const HASH = /^[0-9a-f]{64}$/;
const TASKS = new Set(definition.transitions.map((transition) => transition.taskId));
const ROLES = new Set(definition.transitions.map((transition) => transition.role));

export function canonicalizeManifest(manifest) {
  return JSON.stringify(Object.fromEntries(MANIFEST_KEYS.map((key) => [key, manifest[key]])));
}

/**
 * Parses manifest text and checks that it is a canonical v1 manifest for this process model.
 * Throws an Error whose message says what is wrong; returns the parsed manifest otherwise.
 */
export function validateManifestText(text) {
  let manifest;
  try { manifest = JSON.parse(text); } catch { throw new Error("Manifest is not valid JSON."); }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Manifest is not a JSON object.");
  if (manifest.schemaVersion !== 1) throw new Error("Manifest is not a v1 manifest.");
  if (canonicalizeManifest(manifest) !== text) throw new Error("Manifest is not a canonical v1 manifest.");
  if (typeof manifest.fileHash !== "string" || !HASH.test(manifest.fileHash)) throw new Error("Manifest fileHash is not a SHA-256 hex digest.");
  if (!Number.isInteger(manifest.stepNumber) || manifest.stepNumber < 1) throw new Error("Manifest stepNumber must be a positive integer.");
  if (!Number.isSafeInteger(manifest.fileSize) || manifest.fileSize < 0) throw new Error("Manifest fileSize must be a non-negative integer.");
  if (!TASKS.has(manifest.taskId)) throw new Error(`Manifest taskId ${JSON.stringify(manifest.taskId)} is not a task of the process model.`);
  if (!ROLES.has(manifest.submittedBy)) throw new Error(`Manifest submittedBy ${JSON.stringify(manifest.submittedBy)} is not a role of the process model.`);
  for (const key of ["processInstanceId", "fileName", "mediaType", "createdAt"]) {
    if (typeof manifest[key] !== "string" || manifest[key] === "") throw new Error(`Manifest ${key} must be a non-empty string.`);
  }
  return manifest;
}
