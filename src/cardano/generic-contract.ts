/**
 * Off-chain side of the generic validator (onchain/validators/generic_process.ak).
 * The validator code is the same for every BPMN model; the compiled model (transition table)
 * is applied as a script parameter next to the seed UTxO and the token name. This module turns
 * the BPMN compiler's output (`npm run model:compile`) into that parameter, derives an
 * instance's script, address and policy ID, and encodes/decodes the generic datum and redeemer.
 */
import {
  applyParamsToScript,
  parseDatumCbor,
  resolvePlutusScriptAddress,
  resolvePlutusScriptHash,
} from "@meshsdk/core-cst";
import { stringToHex, type Data, type PlutusScript } from "@meshsdk/common";
import blueprint from "../../onchain/plutus.json";

export const GENERIC_VALIDATOR_TITLE = "generic_process.generic_process.mint";
export const GENERIC_TOKEN_NAME_HEX = stringToHex("PROCESS");

/** The parts of a compiled model the validator needs (see evidence-server/bpmn-model.mjs compileModel). */
export interface CompiledModel {
  modelId: string;
  modelHash: string;
  initialState: string;
  roles: string[];
  transitions: Array<{ taskId: string; from: string; to: string; role: string; evidenceRequired: boolean }>;
}

export interface GenericDatum {
  instanceId: string;
  modelHash: string;
  state: string;
  step: number;
  /** One key hash per model role, in `CompiledModel.roles` order. */
  participants: string[];
  latestEvidenceHash: string;
}

const constr = (alternative: number, fields: unknown[] = []): Data => ({ alternative, fields }) as Data;
const bool = (value: boolean): Data => constr(value ? 1 : 0);
const utf8Hex = (text: string) => stringToHex(text);
const hexUtf8 = (hex: string) => new TextDecoder().decode(Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16)));

/** `ProcessModel { model_hash, initial_state, role_count, transitions }` as Plutus data. */
export function modelParameter(model: CompiledModel): Data {
  if (!/^[0-9a-f]{64}$/.test(model.modelHash)) throw new Error("The model hash must be 32 bytes of hex.");
  const transitions = model.transitions.map((t) => {
    const role = model.roles.indexOf(t.role);
    if (role < 0) throw new Error(`Task ${t.taskId} has role ${t.role}, which the model does not list.`);
    return constr(0, [utf8Hex(t.taskId), utf8Hex(t.from), utf8Hex(t.to), role, bool(t.evidenceRequired)]);
  });
  return constr(0, [model.modelHash, utf8Hex(model.initialState), model.roles.length, transitions]);
}

/** Script, address and policy ID of one process instance of `model`, seeded by `seed`. */
export function deriveGenericContract(model: CompiledModel, seed: { txHash: string; outputIndex: number }) {
  const validator = blueprint.validators.find((item) => item.title === GENERIC_VALIDATOR_TITLE);
  if (!validator) throw new Error("The generic validator is missing from plutus.json.");
  const code = applyParamsToScript(validator.compiledCode, [
    constr(0, [seed.txHash, seed.outputIndex]),
    GENERIC_TOKEN_NAME_HEX,
    modelParameter(model),
  ]);
  const script: PlutusScript = { code, version: "V3" };
  const scriptAddress = resolvePlutusScriptAddress(script, 0);
  const policyId = resolvePlutusScriptHash(scriptAddress);
  return { script, scriptAddress, policyId, tokenUnit: `${policyId}${GENERIC_TOKEN_NAME_HEX}` };
}

/** The participant who must sign `taskId` from `state`, or undefined if the model has no such step. */
export function genericSigner(model: CompiledModel, datum: GenericDatum, taskId: string): string | undefined {
  const t = model.transitions.find((x) => x.taskId === taskId && x.from === datum.state);
  return t ? datum.participants[model.roles.indexOf(t.role)] : undefined;
}

/** The datum the validator expects after `taskId` runs, or an error if the model forbids it. */
export function nextGenericDatum(model: CompiledModel, current: GenericDatum, taskId: string, evidenceHash: string): GenericDatum {
  const t = model.transitions.find((x) => x.taskId === taskId && x.from === current.state);
  if (!t) throw new Error(`Task ${taskId} cannot run in state ${current.state}.`);
  if (t.evidenceRequired !== (evidenceHash !== "")) throw new Error(`Task ${taskId} ${t.evidenceRequired ? "needs" : "takes no"} evidence.`);
  return { ...current, state: t.to, step: current.step + 1, latestEvidenceHash: evidenceHash };
}

export function initialGenericDatum(model: CompiledModel, instanceId: string, participants: string[]): GenericDatum {
  if (participants.length !== model.roles.length) throw new Error(`The model has ${model.roles.length} roles; ${participants.length} participants given.`);
  return { instanceId, modelHash: model.modelHash, state: model.initialState, step: 0, participants, latestEvidenceHash: "" };
}

export function buildGenericDatum(d: GenericDatum): Data {
  return constr(0, [d.instanceId, d.modelHash, utf8Hex(d.state), d.step, d.participants, d.latestEvidenceHash]);
}

export function buildExecuteTaskRedeemer(taskId: string, evidenceHash: string): Data {
  return constr(0, [utf8Hex(taskId), evidenceHash]);
}

export function buildStartProcessRedeemer(): Data {
  return constr(0);
}

type Json = { constructor?: number | bigint; fields?: Json[]; bytes?: string; int?: number | bigint; list?: Json[] };

/** Decodes the inline datum CBOR of a generic state UTxO. */
export function decodeGenericDatum(cbor: string): GenericDatum {
  const root = parseDatumCbor<Json>(cbor);
  const f = root.fields;
  if (Number(root.constructor) !== 0 || !f || f.length !== 6) throw new Error("The state UTxO contains an unexpected generic datum.");
  const bytes = (x: Json, what: string) => { if (typeof x.bytes !== "string") throw new Error(`Datum field ${what} is not bytes.`); return x.bytes; };
  if (!f[4].list) throw new Error("Datum field participants is not a list.");
  return {
    instanceId: bytes(f[0], "instance_id"),
    modelHash: bytes(f[1], "model_hash"),
    state: hexUtf8(bytes(f[2], "state")),
    step: Number(f[3].int),
    participants: f[4].list.map((p, i) => bytes(p, `participants[${i}]`)),
    latestEvidenceHash: bytes(f[5], "latest_evidence_hash"),
  };
}
