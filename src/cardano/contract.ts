import {
  applyParamsToScript,
  parseDatumCbor as deserializeDatum,
  resolvePlutusScriptAddress,
  resolvePlutusScriptHash,
} from "@meshsdk/core-cst";
import { stringToHex, type Asset, type Data, type PlutusScript, type UTxO } from "@meshsdk/common";
import blueprint from "../../onchain/plutus.json";
import firstBlueprint from "../../onchain/plutus-v1.json";
import type { ContractVersion } from "../domain/process";
import type { ProcessState, Role, TaskId, TransitionDefinition } from "../domain/types";

export const PROCESS_TOKEN_NAME = "PROCESS";
export const PROCESS_TOKEN_NAME_HEX = stringToHex(PROCESS_TOKEN_NAME);
/** The deposit every process locks. The validator accepts exactly this amount (onchain/lib/deposit.ak). */
export const STATE_LOVELACE = "3000000";

const stateAlternative: Record<ProcessState, number> = {
  draft: 0,
  submitted: 1,
  under_review: 2,
  revision_requested: 3,
  approved: 4,
  archived: 5,
  rejected: 6,
  withdrawn: 7,
};

const alternativeState = Object.fromEntries(
  Object.entries(stateAlternative).map(([state, alternative]) => [alternative, state]),
) as Record<number, ProcessState>;

const taskAlternative: Record<TaskId, number> = {
  submit_document: 0,
  start_review: 1,
  request_revision: 2,
  resubmit_document: 3,
  approve_document: 4,
  archive_document: 5,
  reject_document: 6,
  withdraw_document: 7,
};

export interface RoleCredentials {
  applicant: string;
  reviewer: string;
  manager: string;
  archivist: string;
}

export interface ChainProcessDatum {
  instanceId: string;
  modelHash: string;
  state: ProcessState;
  step: number;
  roles: RoleCredentials;
  latestEvidenceHash: string;
  /** Key that paid the deposit and gets it back. Null in datums of the first contract version. */
  depositor: string | null;
  contractVersion: ContractVersion;
}

function constr(alternative: number, fields: unknown[] = []): Data {
  return { alternative, fields } as Data;
}

export function outputReferenceData(txHash: string, outputIndex: number): Data {
  return constr(0, [txHash, outputIndex]);
}

export function buildProcessDatum(datum: ChainProcessDatum): Data {
  if (!datum.depositor) throw new Error("A process datum needs the depositor's key hash.");
  return constr(0, [
    datum.instanceId,
    datum.modelHash,
    constr(stateAlternative[datum.state]),
    datum.step,
    datum.roles.applicant,
    datum.roles.reviewer,
    datum.roles.manager,
    datum.roles.archivist,
    datum.latestEvidenceHash,
    datum.depositor,
  ]);
}

type JsonData =
  | { constructor: number | bigint; fields: JsonData[] }
  | { bytes: string }
  | { int: number | bigint }
  | { list: JsonData[] }
  | { map: unknown[] };

function jsonConstr(value: JsonData | undefined, what: string): { constructor: number; fields: JsonData[] } {
  if (!value || !("fields" in value)) throw new Error(`The process datum field ${what} is not a constructor.`);
  return { constructor: Number(value.constructor), fields: value.fields };
}

function jsonBytes(value: JsonData | undefined, what: string): string {
  if (!value || !("bytes" in value)) throw new Error(`The process datum field ${what} is not a byte string.`);
  return value.bytes;
}

function jsonInt(value: JsonData | undefined, what: string): number {
  if (!value || !("int" in value)) throw new Error(`The process datum field ${what} is not an integer.`);
  return Number(value.int);
}

/** Decodes inline datum CBOR. Mesh's parseDatumCbor yields the JSON form ({constructor}, {bytes}, {int}). */
export function decodeProcessDatum(datumCbor: string): ChainProcessDatum {
  const decoded = jsonConstr(deserializeDatum<JsonData>(datumCbor), "root");
  if (decoded.constructor !== 0 || (decoded.fields.length !== 9 && decoded.fields.length !== 10)) {
    throw new Error("The state UTxO contains an unexpected process datum.");
  }
  const f = decoded.fields;
  const parsedState = alternativeState[jsonConstr(f[2], "state").constructor];
  if (!parsedState) throw new Error("The state UTxO contains an unknown process state.");
  return {
    instanceId: jsonBytes(f[0], "instance_id"),
    modelHash: jsonBytes(f[1], "model_hash"),
    state: parsedState,
    step: jsonInt(f[3], "step"),
    roles: {
      applicant: jsonBytes(f[4], "applicant"),
      reviewer: jsonBytes(f[5], "reviewer"),
      manager: jsonBytes(f[6], "manager"),
      archivist: jsonBytes(f[7], "archivist"),
    },
    latestEvidenceHash: jsonBytes(f[8], "latest_evidence_hash"),
    depositor: f.length === 10 ? jsonBytes(f[9], "depositor") : null,
    contractVersion: f.length === 10 ? 2 : 1,
  };
}

export function buildExecuteRedeemer(taskId: TaskId, evidenceHash: string): Data {
  return constr(0, [constr(taskAlternative[taskId]), evidenceHash]);
}

/** `Close`: burn the token and return the deposit. Accepted in an end state only. */
export function buildCloseRedeemer(): Data {
  return constr(1);
}

/** `Cancel`: as Close, but before an end state and only with the manager's signature too. */
export function buildCancelRedeemer(): Data {
  return constr(2);
}

export function buildMintRedeemer(): Data {
  return constr(0);
}

export function buildBurnRedeemer(): Data {
  return constr(1);
}

/** `version` 1 is only for recognising old processes; new ones always use the current validator. */
export function deriveProcessContract(seed: UTxO, version: ContractVersion = 2) {
  const validator = (version === 1 ? firstBlueprint : blueprint).validators.find((item) => item.title === "process.process_state.mint");
  if (!validator) throw new Error("The process validator is missing from plutus.json.");
  const scriptCbor = applyParamsToScript(validator.compiledCode, [
    outputReferenceData(seed.input.txHash, seed.input.outputIndex),
    PROCESS_TOKEN_NAME_HEX,
  ]);
  const script: PlutusScript = { code: scriptCbor, version: "V3" };
  const scriptAddress = resolvePlutusScriptAddress(script, 0);
  const policyId = resolvePlutusScriptHash(scriptAddress);
  return { script, scriptAddress, policyId, tokenUnit: `${policyId}${PROCESS_TOKEN_NAME_HEX}` };
}

export function stateAssets(tokenUnit: string): Asset[] {
  return [
    { unit: "lovelace", quantity: STATE_LOVELACE },
    { unit: tokenUnit, quantity: "1" },
  ];
}

export function roleCredential(datum: ChainProcessDatum, role: Role): string {
  return datum.roles[role];
}

/** Key hashes that must all sign the task, the initiating role first. */
export function requiredSigners(datum: ChainProcessDatum, transition: TransitionDefinition): string[] {
  return transition.signers.map((role) => datum.roles[role]);
}

export function selectStateUtxo(utxos: UTxO[], tokenUnit: string): UTxO {
  const matches = utxos.filter((utxo) =>
    utxo.output.amount.some((asset) => asset.unit === tokenUnit && asset.quantity === "1"),
  );
  if (!matches.length) throw new Error("No UTxO holds the process token any more: the process has been closed.");
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one process state UTxO, found ${matches.length}.`);
  }
  if (!matches[0].output.plutusData) throw new Error("The process state UTxO has no inline datum.");
  return matches[0];
}
