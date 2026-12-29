import type { ProcessGateway } from "../chain/gateway";
import type { ExecutionRecord } from "../domain/types";
import { ARCHIVE_RECORD_NAME, archiveRecordProblems } from "./archive";
import type { EvidenceStore } from "./store";
import { verifyStoredEvidence, type EvidenceCheck } from "./verify";

/** Checks one commitment and, for the archive step, that the archive record lists the whole process. */
export async function checkCommitment(input: {
  store: EvidenceStore;
  onChainHash: string;
  onChainSource: string;
  record: Pick<ExecutionRecord, "instanceId" | "step" | "taskId">;
  history: ExecutionRecord[];
}): Promise<EvidenceCheck> {
  const { store, onChainHash, onChainSource, record, history } = input;
  const check = await verifyStoredEvidence({
    store, onChainHash, onChainSource,
    expected: { instanceId: record.instanceId, step: record.step, taskId: record.taskId },
  });
  // Archive steps of the first contract version carry no evidence, so they never get here.
  if (check.status !== "verified" || record.taskId !== "archive_document") return check;
  const file = check.files?.find((item) => item.fileName === ARCHIVE_RECORD_NAME);
  const problems = file?.blob ? archiveRecordProblems(await file.blob.text(), history, record.step) : ["The step has no archive record."];
  return problems.length ? { ...check, status: "archive_record_mismatch", summary: problems.join(" ") } : check;
}

/** Reads the commitment of a history record from the ledger and checks the evidence behind it. */
export async function checkRecord(gateway: ProcessGateway, record: ExecutionRecord, history: ExecutionRecord[]): Promise<EvidenceCheck> {
  const failed = (summary: string, onChainSource = "unavailable"): EvidenceCheck =>
    ({ status: "error", summary, onChainHash: "", onChainSource, checkedAt: new Date().toISOString() });
  let commitment;
  try {
    commitment = await gateway.getEvidenceCommitment(record);
  } catch (error) {
    return failed(`Could not read the on-chain commitment: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  if (!commitment.hash) return failed("The ledger records no evidence commitment for this step.", commitment.source);
  return checkCommitment({ store: gateway.evidenceStore, onChainHash: commitment.hash, onChainSource: commitment.source, record, history });
}
