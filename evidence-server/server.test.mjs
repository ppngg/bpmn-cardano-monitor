import { mkdtemp, rm } from "node:fs/promises";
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
});
