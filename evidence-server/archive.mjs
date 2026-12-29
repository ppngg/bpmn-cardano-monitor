// The archive record: evidence of "Archive document" that lists every earlier evidence commitment.
// Mirrors archiveRecordProblems in src/evidence/archive.ts.

export const ARCHIVE_RECORD_NAME = "archive-record.json";

/** What the record gets wrong compared with the chain's own transitions before `step` (empty = complete). */
export function archiveRecordProblems(text, transitions, step) {
  let content;
  try { content = JSON.parse(text); } catch { return ["The archive record is not valid JSON."]; }
  if (content?.type !== "archive-record" || !Array.isArray(content.evidence)) return ["The file is not an archive record."];
  const onChain = transitions.filter((item) => item.evidenceHash && item.step < step);
  const problems = [];
  for (const item of onChain) {
    const listed = content.evidence.find((entry) => entry.step === item.step);
    if (!listed) problems.push(`Step ${item.step} is missing from the archive record.`);
    else if (listed.manifestHash !== item.evidenceHash || listed.txHash !== item.txHash) problems.push(`Step ${item.step} in the archive record differs from the chain.`);
  }
  if (content.evidence.length > onChain.length) problems.push("The archive record lists steps the chain does not have.");
  return problems;
}
