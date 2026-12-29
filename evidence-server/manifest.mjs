// Canonical evidence manifest forms; must match src/evidence/hash.ts canonicalizeManifest.
// Version 1 binds one file, version 2 a list of files. Test vectors: test-vectors/evidence-manifest-v1.json
// and -v2.json (spec in test-vectors/README.md).
import current from "../src/domain/transitions.json" with { type: "json" };
import first from "../src/domain/transitions-v1.json" with { type: "json" };

const FILE_KEYS = ["fileHash", "fileName", "fileSize", "mediaType"];
const BINDING_KEYS = ["processInstanceId", "schemaVersion", "stepNumber", "submittedBy", "taskId"];
export const MANIFEST_KEYS = {
  1: ["createdAt", ...FILE_KEYS, ...BINDING_KEYS],
  2: ["createdAt", "files", ...BINDING_KEYS],
};

const HASH = /^[0-9a-f]{64}$/;
// Manifest version 1 came with the first contract version, version 2 with the current one.
const TRANSITIONS = { 1: first.transitions, 2: current.transitions };

const pick = (source, keys) => Object.fromEntries(keys.map((key) => [key, source[key]]));

export function canonicalizeManifest(manifest) {
  const keys = MANIFEST_KEYS[manifest.schemaVersion];
  if (!keys) throw new Error("Manifest version is unknown.");
  return JSON.stringify(manifest.schemaVersion === 1 ? pick(manifest, keys)
    : { ...pick(manifest, keys), files: manifest.files.map((file) => pick(file, FILE_KEYS)) });
}

/** The files a manifest of either version binds, in manifest order. */
export const manifestFiles = (manifest) => (manifest.schemaVersion === 1 ? [pick(manifest, FILE_KEYS)] : manifest.files);

/** The role that submits the evidence of a task, by the process rules the manifest version belongs to. */
export const submitterOf = (manifest) =>
  TRANSITIONS[manifest.schemaVersion]?.find((transition) => transition.taskId === manifest.taskId)?.role;

const nonEmpty = (value) => typeof value === "string" && value !== "";

/**
 * Parses manifest text and checks that it is a canonical manifest for this process model.
 * Throws an Error whose message says what is wrong; returns the parsed manifest otherwise.
 */
export function validateManifestText(text) {
  let manifest;
  try { manifest = JSON.parse(text); } catch { throw new Error("Manifest is not valid JSON."); }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Manifest is not a JSON object.");
  const version = manifest.schemaVersion;
  if (version !== 1 && version !== 2) throw new Error("Manifest is not a v1 or v2 manifest.");
  if (version === 2) {
    if (!Array.isArray(manifest.files) || !manifest.files.length) throw new Error("Manifest files must be a non-empty list.");
    if (manifest.files.some((file) => file === null || typeof file !== "object")) throw new Error("Manifest files must be objects.");
  }
  if (canonicalizeManifest(manifest) !== text) throw new Error(`Manifest is not a canonical v${version} manifest.`);
  const files = manifestFiles(manifest);
  for (const file of files) {
    if (typeof file.fileHash !== "string" || !HASH.test(file.fileHash)) throw new Error("Manifest fileHash is not a SHA-256 hex digest.");
    if (!Number.isSafeInteger(file.fileSize) || file.fileSize < 0) throw new Error("Manifest fileSize must be a non-negative integer.");
    for (const key of ["fileName", "mediaType"]) if (!nonEmpty(file[key])) throw new Error(`Manifest ${key} must be a non-empty string.`);
  }
  if (new Set(files.map((file) => file.fileHash)).size !== files.length) throw new Error("Manifest lists the same file twice.");
  if (!Number.isInteger(manifest.stepNumber) || manifest.stepNumber < 1) throw new Error("Manifest stepNumber must be a positive integer.");
  const transitions = TRANSITIONS[version];
  if (!transitions.some((item) => item.taskId === manifest.taskId)) throw new Error(`Manifest taskId ${JSON.stringify(manifest.taskId)} is not a task of the process model.`);
  if (!transitions.some((item) => item.role === manifest.submittedBy)) throw new Error(`Manifest submittedBy ${JSON.stringify(manifest.submittedBy)} is not a role of the process model.`);
  for (const key of ["processInstanceId", "createdAt"]) if (!nonEmpty(manifest[key])) throw new Error(`Manifest ${key} must be a non-empty string.`);
  return manifest;
}
