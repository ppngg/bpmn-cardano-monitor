// The evidence pipeline does not depend on the kind of evidence: a photo and a GPS/telemetry log
// go through the same manifest, the same content-addressed store and the same verification as a
// document. Uses the real evidence server and the browser verifier.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEvidenceServer } from "./server.mjs";
import { createEvidenceManifest } from "../src/evidence/hash.ts";
import { HttpEvidenceStore } from "../src/evidence/store.ts";
import { verifyStoredEvidence } from "../src/evidence/verify.ts";

const EXAMPLES = join(import.meta.dirname, "..", "examples", "evidence");
let server;
let dir;
let store;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "evidence-types-"));
  server = createEvidenceServer({ dataDir: dir });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  store = new HttpEvidenceStore(`http://127.0.0.1:${server.address().port}`);
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const cases = [
  { name: "delivery-photo.jpg", type: "image/jpeg", step: 1, taskId: "submit_document", role: "applicant",
    // Flip one byte in the middle of the image data.
    tamper: (bytes) => { const copy = Buffer.from(bytes); copy[copy.length >> 1] ^= 0x01; return copy; } },
  { name: "delivery-telemetry.csv", type: "text/csv", step: 4, taskId: "resubmit_document", role: "applicant",
    // Move one GPS reading by one unit in the last decimal place.
    tamper: (bytes) => Buffer.from(bytes.toString("utf8").replace("11.106002,", "11.106003,")) },
];

async function commit({ name, type, step, taskId, role }) {
  const bytes = await readFile(join(EXAMPLES, name));
  const file = new File([bytes], name, { type });
  const evidence = await createEvidenceManifest({ file, processInstanceId: "PROC-TYPES", stepNumber: step, taskId, submittedBy: role,
    createdAt: "2026-12-20T03:10:00.000Z" });
  await store.putEvidence({ file, ...evidence });
  return { bytes, ...evidence };
}

describe("evidence of different kinds", () => {
  for (const item of cases) {
    it(`commits and verifies ${item.name} (${item.type})`, async () => {
      const { bytes, manifest, manifestHash } = await commit(item);
      expect(manifest).toMatchObject({ fileName: item.name, mediaType: item.type, fileSize: bytes.length });
      expect(manifestHash).toMatch(/^[0-9a-f]{64}$/); // 32 bytes on-chain, whatever the file
      const check = await verifyStoredEvidence({ store, onChainHash: manifestHash, onChainSource: "test",
        expected: { instanceId: "PROC-TYPES", step: item.step, taskId: item.taskId } });
      expect(check.status).toBe("verified");
      expect(check.fileHash).toBe(manifest.fileHash);
    });

    it(`detects a one-byte change in ${item.name}`, async () => {
      const { bytes, manifest, manifestHash } = await commit(item);
      const changed = item.tamper(bytes);
      expect(changed.equals(bytes)).toBe(false);
      await writeFile(join(dir, "blobs", manifest.fileHash), changed);
      const check = await verifyStoredEvidence({ store, onChainHash: manifestHash, onChainSource: "test" });
      expect(check.status).toBe("file_mismatch");
    });
  }
});
