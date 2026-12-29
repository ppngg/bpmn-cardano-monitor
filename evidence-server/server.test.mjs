import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let server;
let base;
let dir;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "evidence-"));
  process.env.EVIDENCE_DIR = dir;
  const { createEvidenceServer } = await import("./server.mjs");
  server = createEvidenceServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const sha = (value) => createHash("sha256").update(value).digest("hex");

describe("evidence server", () => {
  it("stores and returns content by its hash", async () => {
    const body = "evidence bytes";
    expect((await fetch(`${base}/blobs/${sha(body)}`, { method: "PUT", body })).status).toBe(201);
    const response = await fetch(`${base}/blobs/${sha(body)}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
  });

  it("refuses bytes that do not hash to the key", async () => {
    expect((await fetch(`${base}/blobs/${sha("a")}`, { method: "PUT", body: "b" })).status).toBe(400);
  });

  it("requires manifests to be JSON", async () => {
    expect((await fetch(`${base}/manifests/${sha("nope")}`, { method: "PUT", body: "nope" })).status).toBe(400);
    expect((await fetch(`${base}/manifests/${sha("{}")}`, { method: "PUT", body: "{}" })).status).toBe(201);
  });

  it("returns 404 for unknown hashes and paths", async () => {
    expect((await fetch(`${base}/blobs/${"0".repeat(64)}`)).status).toBe(404);
    expect((await fetch(`${base}/blobs/../../etc/passwd`)).status).toBe(404);
  });

  it("keeps one half-signed transaction per process until it is deleted", async () => {
    const path = `${base}/pending/preview/${"ab".repeat(28)}`;
    const pending = { step: 3, taskId: "approve_document", txHash: "aa".repeat(32), txCbor: "84a0", firstSigner: "02".repeat(28), evidenceManifestHash: "bb".repeat(32), signedAt: "2026-12-28T09:00:00.000Z" };
    const put = (body) => fetch(path, { method: "PUT", body: JSON.stringify(body) });
    expect((await fetch(path)).status).toBe(404);
    for (const wrong of [{ txCbor: "not hex" }, { txHash: "aa" }, { step: 0 }, { firstSigner: null }, { signedAt: "soon" }]) expect((await put({ ...pending, ...wrong })).status).toBe(400);
    expect((await put({ ...pending, extra: "dropped" })).status).toBe(201);
    expect(await (await fetch(path)).json()).toEqual({ network: "preview", processId: "ab".repeat(28), ...pending });
    expect((await fetch(path, { method: "DELETE" })).status).toBe(200);
    expect((await fetch(path)).status).toBe(404);
  });

  it("appends transaction times to a file", async () => {
    const at = "2026-12-28T09:00:00.000Z";
    const timing = { network: "preview", processId: "ab".repeat(28), label: "Start review", step: 2, txHash: "aa".repeat(32), submittedAt: at, seenInBlockAt: at, visibleAt: at };
    const post = (body) => fetch(`${base}/timings`, { method: "POST", body: JSON.stringify(body) });
    expect((await post(timing)).status).toBe(201);
    expect((await post({ ...timing, step: 3, firstSignedAt: at })).status).toBe(201);
    expect((await post({ ...timing, visibleAt: "later" })).status).toBe(400);
    const lines = (await readFile(join(dir, "timings.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([timing, { ...timing, step: 3, firstSignedAt: at }]);
  });
});
