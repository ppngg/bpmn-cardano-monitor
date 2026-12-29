import type { ExecutionRecord } from "../domain/types";
import type { EvidenceCheck } from "./verify";

/**
 * The evidence of "Archive document": a list of every evidence commitment of the process and the
 * result of checking it. The archivist's DApp writes it, the manager's DApp compares it with the
 * chain before the second signature, and the integrity check compares it again later.
 */
export const ARCHIVE_RECORD_NAME = "archive-record.json";

export interface ArchiveRecord {
  type: "archive-record";
  version: 1;
  processId: string;
  instanceId: string;
  modelHash: string;
  createdAt: string;
  evidence: Array<{
    step: number;
    taskId: string;
    txHash: string;
    manifestHash: string;
    check: "verified";
    files: Array<{ fileName: string; fileHash: string }>;
  }>;
}

const committed = (records: ExecutionRecord[]) => records.filter((record) => record.evidenceManifestHash);

/** Checks every evidence step and writes the record. Refuses if anything is missing or altered. */
export async function buildArchiveRecord(input: {
  processId: string;
  instanceId: string;
  modelHash: string;
  createdAt: string;
  records: ExecutionRecord[];
  check: (record: ExecutionRecord) => Promise<EvidenceCheck>;
}): Promise<File> {
  const evidence: ArchiveRecord["evidence"] = [];
  for (const record of committed(input.records)) {
    const result = await input.check(record);
    if (result.status !== "verified") {
      throw new Error(`The process cannot be archived: the evidence of step ${record.step} (${record.taskLabel}) did not pass the check. ${result.summary}`);
    }
    evidence.push({
      step: record.step, taskId: record.taskId, txHash: record.txHash, manifestHash: record.evidenceManifestHash!, check: "verified",
      files: (result.files ?? []).map(({ fileName, fileHash }) => ({ fileName, fileHash })),
    });
  }
  const { processId, instanceId, modelHash, createdAt } = input;
  const content: ArchiveRecord = { type: "archive-record", version: 1, processId, instanceId, modelHash, createdAt, evidence };
  return new File([`${JSON.stringify(content, null, 2)}\n`], ARCHIVE_RECORD_NAME, { type: "application/json" });
}

/** What the record gets wrong compared with the chain's own history up to `step` (empty = complete). */
export function archiveRecordProblems(text: string, records: ExecutionRecord[], step: number): string[] {
  let content: ArchiveRecord;
  try { content = JSON.parse(text) as ArchiveRecord; } catch { return ["The archive record is not valid JSON."]; }
  if (content?.type !== "archive-record" || !Array.isArray(content.evidence)) return ["The file is not an archive record."];
  const problems: string[] = [];
  const onChain = committed(records).filter((record) => record.step < step);
  for (const record of onChain) {
    const listed = content.evidence.find((item) => item.step === record.step);
    if (!listed) problems.push(`Step ${record.step} is missing from the archive record.`);
    else if (listed.manifestHash !== record.evidenceManifestHash || listed.txHash !== record.txHash) problems.push(`Step ${record.step} in the archive record differs from the chain.`);
  }
  if (content.evidence.length > onChain.length) problems.push("The archive record lists steps the chain does not have.");
  return problems;
}
