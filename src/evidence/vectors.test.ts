// Browser side of the manifest test vectors: the app's own canonicalization and Web Crypto hash.
import { describe, expect, it } from "vitest";
import vectors from "../../test-vectors/evidence-manifest-v1.json";
import { canonicalizeManifest, sha256 } from "./hash";
import { buildExecuteRedeemer, decodeProcessDatum } from "../cardano/contract";
import type { EvidenceManifest } from "../domain/types";

describe("evidence manifest v1 test vectors (browser code)", () => {
  it.each(vectors.vectors.map((v) => [v.name, v] as const))("%s: canonical bytes and commitment", async (_name, vector) => {
    const canonical = canonicalizeManifest(vector.manifest as EvidenceManifest);
    expect(canonical).toBe(vector.canonical);
    expect(new TextEncoder().encode(canonical).length).toBe(vector.canonicalUtf8Length);
    expect(await sha256(canonical)).toBe(vector.manifestHash);
  });

  it.each(vectors.equivalents.map((v) => [v.name, v] as const))("%s canonicalizes to its vector", (_name, item) =>
    expect(canonicalizeManifest(item.input as EvidenceManifest)).toBe(vectors.vectors.find((v) => v.name === item.canonicalizesTo)!.canonical));
});

describe("evidence commitment in the process datum and redeemer", () => {
  const hash = vectors.vectors.find((v) => v.name === vectors.onChain.vector)!.manifestHash;
  it("decodes the commitment from the inline datum CBOR", () =>
    expect(decodeProcessDatum(vectors.onChain.datumCbor)).toMatchObject({ state: "submitted", step: 1, latestEvidenceHash: hash }));
  it("puts the commitment in the Execute redeemer", () =>
    expect(buildExecuteRedeemer("submit_document", hash)).toEqual(vectors.onChain.redeemer));
});
