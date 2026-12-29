import { describe, expect, it } from "vitest";
import { createEvidenceManifest } from "./hash";
import { MemoryEvidenceStore } from "./store";
import { verifyStoredEvidence } from "./verify";

const encoder = new TextEncoder();

async function stored(content = "signed proposal v1") {
  const store = new MemoryEvidenceStore();
  const file = new File([content], "proposal.txt", { type: "text/plain" });
  const evidence = await createEvidenceManifest({ files: [file], processInstanceId: "PROC-1", stepNumber: 1, taskId: "submit_document", submittedBy: "applicant", createdAt: "2026-12-17T00:00:00.000Z" });
  await store.putEvidence({ files: [file], ...evidence });
  return { store, ...evidence };
}

const expected = { instanceId: "PROC-1", step: 1, taskId: "submit_document" as const };

describe("verifyStoredEvidence", () => {
  it("verifies untouched evidence against the on-chain hash", async () => {
    const { store, manifestHash, manifest } = await stored();
    const check = await verifyStoredEvidence({ store, onChainHash: manifestHash, onChainSource: "test", expected });
    expect(check.status).toBe("verified");
    expect(check.fileHash).toBe(manifest.files[0].fileHash);
    expect(check.manifestHash).toBe(manifestHash);
  });

  it("detects a replaced evidence file", async () => {
    const { store, manifestHash, manifest } = await stored();
    store.files.set(manifest.files[0].fileHash, new Blob(["signed proposal v2"]));
    expect((await verifyStoredEvidence({ store, onChainHash: manifestHash, onChainSource: "test", expected })).status).toBe("file_mismatch");
  });

  it("detects an edited manifest", async () => {
    const { store, manifestHash, manifest } = await stored();
    store.manifests.set(manifestHash, encoder.encode(JSON.stringify({ ...manifest, submittedBy: "manager" })));
    expect((await verifyStoredEvidence({ store, onChainHash: manifestHash, onChainSource: "test", expected })).status).toBe("manifest_mismatch");
  });

  it("reports missing evidence", async () => {
    const { store, manifestHash, manifest } = await stored();
    expect((await verifyStoredEvidence({ store, onChainHash: "00".repeat(32), onChainSource: "test" })).status).toBe("manifest_missing");
    store.files.delete(manifest.files[0].fileHash);
    expect((await verifyStoredEvidence({ store, onChainHash: manifestHash, onChainSource: "test" })).status).toBe("file_missing");
  });

  it("rejects evidence bound to a different step", async () => {
    const { store, manifestHash } = await stored();
    const check = await verifyStoredEvidence({ store, onChainHash: manifestHash, onChainSource: "test", expected: { ...expected, step: 3 } });
    expect(check.status).toBe("binding_mismatch");
  });

  it("rejects evidence whose manifest names the wrong role for the task", async () => {
    const store = new MemoryEvidenceStore();
    const file = new File(["signed proposal v1"], "proposal.txt", { type: "text/plain" });
    const evidence = await createEvidenceManifest({ files: [file], processInstanceId: "PROC-1", stepNumber: 1, taskId: "submit_document", submittedBy: "manager", createdAt: "2026-12-17T00:00:00.000Z" });
    await store.putEvidence({ files: [file], ...evidence });
    const check = await verifyStoredEvidence({ store, onChainHash: evidence.manifestHash, onChainSource: "test", expected });
    expect(check.status).toBe("binding_mismatch");
    expect(check.summary).toContain("applicant");
  });
});
