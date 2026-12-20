import { Buffer } from "buffer";

Object.assign(globalThis, {
  Buffer,
  global: globalThis,
  process: { env: {}, browser: true, version: "" },
});

void import("./main");
