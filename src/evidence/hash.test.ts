import { describe, expect, it } from "vitest";
import { canonicalizeManifest, sha256 } from "./hash";
import type { EvidenceManifest } from "../domain/types";

const manifest: EvidenceManifest = { schemaVersion: 1, processInstanceId: "PROC-1", stepNumber: 1, taskId: "submit_document", fileName: "proposal.txt", mediaType: "text/plain", fileSize: 5, fileHash: "abc", createdAt: "2027-01-01T00:00:00.000Z", submittedBy: "applicant" };

describe("evidence commitments", () => {
  it("is deterministic", async () => expect(await sha256(canonicalizeManifest(manifest))).toBe(await sha256(canonicalizeManifest({ ...manifest }))));
  it("changes when bound metadata changes", async () => expect(await sha256(canonicalizeManifest(manifest))).not.toBe(await sha256(canonicalizeManifest({ ...manifest, stepNumber: 2 }))));
  it("uses a 32-byte digest", async () => expect(await sha256("evidence")).toMatch(/^[0-9a-f]{64}$/));
});
