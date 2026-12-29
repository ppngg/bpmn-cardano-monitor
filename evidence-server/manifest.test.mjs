// Node side of the manifest test vectors (the browser side is src/evidence/vectors.test.ts).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import version1 from "../test-vectors/evidence-manifest-v1.json" with { type: "json" };
import version2 from "../test-vectors/evidence-manifest-v2.json" with { type: "json" };
import { canonicalizeManifest, MANIFEST_KEYS, validateManifestText } from "./manifest.mjs";

const sha256 = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

describe.each([[1, version1], [2, version2]])("evidence manifest v%i test vectors (Node)", (version, vectors) => {
  it("uses the documented key order", () => expect(MANIFEST_KEYS[version]).toEqual(vectors.keyOrder));

  it.each(vectors.vectors.map((v) => [v.name, v]))("%s: canonical bytes and commitment", (_name, vector) => {
    const canonical = canonicalizeManifest(vector.manifest);
    expect(canonical).toBe(vector.canonical);
    expect(Buffer.byteLength(canonical, "utf8")).toBe(vector.canonicalUtf8Length);
    expect(sha256(canonical)).toBe(vector.manifestHash);
    expect(validateManifestText(canonical)).toEqual(vector.manifest);
  });

  it("gives every vector a distinct commitment", () =>
    expect(new Set(vectors.vectors.map((v) => v.manifestHash)).size).toBe(vectors.vectors.length));

  it.each(vectors.equivalents.map((v) => [v.name, v]))("%s canonicalizes to its vector", (_name, item) =>
    expect(canonicalizeManifest(item.input)).toBe(vectors.vectors.find((v) => v.name === item.canonicalizesTo).canonical));

  it.each(vectors.rejected.map((v) => [v.name, v]))("rejects %s", (_name, item) =>
    expect(() => validateManifestText(item.text)).toThrow(/Manifest/));
});
