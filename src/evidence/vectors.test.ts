// Browser side of the manifest test vectors: the app's own canonicalization and Web Crypto hash.
import { describe, expect, it } from "vitest";
import version1 from "../../test-vectors/evidence-manifest-v1.json";
import version2 from "../../test-vectors/evidence-manifest-v2.json";
import { canonicalizeManifest, sha256 } from "./hash";
import { buildExecuteRedeemer, decodeProcessDatum } from "../cardano/contract";
import type { EvidenceManifest } from "../domain/types";

interface Vectors {
  vectors: Array<{ name: string; manifest: unknown; canonical: string; canonicalUtf8Length: number; manifestHash: string }>;
  equivalents: Array<{ name: string; input: unknown; canonicalizesTo: string }>;
}

describe.each([[1, version1 as Vectors], [2, version2 as Vectors]] as const)("evidence manifest v%i test vectors (browser code)", (_version, vectors) => {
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
  const hash = version1.vectors.find((v) => v.name === version1.onChain.vector)!.manifestHash;
  it("decodes the commitment from the inline datum CBOR", () =>
    expect(decodeProcessDatum(version1.onChain.datumCbor)).toMatchObject({ state: "submitted", step: 1, latestEvidenceHash: hash }));
  it("puts the commitment in the Execute redeemer", () =>
    expect(buildExecuteRedeemer("submit_document", hash)).toEqual(version1.onChain.redeemer));
});
