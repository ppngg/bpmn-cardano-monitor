// Is a process guarded by our validator? A thread token proves nothing by itself: anyone can deploy a
// script without rules that mints a PROCESS token and writes datums of the same shape. The process id
// is the hash of the script with the seed UTxO as a parameter, and the creation transaction spends
// that seed. So applying each input of the creation to our compiled code must give the process id.

import { readFileSync } from "node:fs";
import { applyParamsToScript, resolvePlutusScriptAddress, resolvePlutusScriptHash } from "@meshsdk/core-cst";

const TOKEN_NAME_HEX = "50524f43455353"; // "PROCESS"
const compiledCode = (file) => JSON.parse(readFileSync(new URL(`../onchain/${file}`, import.meta.url), "utf8"))
  .validators.find((item) => item.title === "process.process_state.mint").compiledCode;
const VERSIONS = { v2: compiledCode("plutus.json"), v1: compiledCode("plutus-v1.json") };

export const UNKNOWN_VALIDATOR_WARNING = "This process was not created with our validator, so nothing guarantees that its steps followed the rules.";

export function processIdFor(version, txHash, index) {
  const code = applyParamsToScript(VERSIONS[version], [{ alternative: 0, fields: [txHash, index] }, TOKEN_NAME_HEX]);
  return resolvePlutusScriptHash(resolvePlutusScriptAddress({ code, version: "V3" }, 0));
}

/** "v2", "v1", or "unknown" when no input of the creation transaction gives this process id. */
export function identifyValidator(creationTx, policyId) {
  for (const version of Object.keys(VERSIONS)) {
    for (const input of creationTx?.inputs ?? []) {
      if (processIdFor(version, input.tx_hash, Number(input.tx_index)) === policyId) return version;
    }
  }
  return "unknown";
}
