import { useEffect, useMemo, useState } from "react";
import type { ProcessGateway } from "../chain/gateway";
import type { ExecutionRecord } from "../domain/types";
import { checkRecord } from "../evidence/check-record";
import type { CheckedFile, EvidenceCheck } from "../evidence/verify";
import { statusText } from "./History";

const TEXT = /^(text\/(plain|csv|markdown)|application\/json)$/;
const TEXT_NAME = /\.(txt|csv|json|md|log)$/i;
// Only types a browser shows without running anything from the file.
const IMAGE = /^image\/(png|jpeg|gif|webp|avif|bmp)$/;
const PREVIEW_LINES = 12;

const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function FilePreview({ file }: { file: CheckedFile }) {
  const url = useMemo(() => file.blob ? URL.createObjectURL(file.blob) : null, [file.blob]);
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const isText = TEXT.test(file.mediaType) || TEXT_NAME.test(file.fileName);
  useEffect(() => { if (file.blob && isText) void file.blob.text().then(setText); }, [file.blob, isText]);

  if (!file.blob || !url) return <p className="failed">{file.status === "altered" ? "The stored file was changed. It is not shown." : "The file is missing from the evidence store."}</p>;
  if (IMAGE.test(file.mediaType)) return <img src={url} alt={file.fileName} />;
  if (file.mediaType === "application/pdf") return open ? <iframe src={url} title={file.fileName} /> : <button className="verify-button" onClick={() => setOpen(true)}>Show PDF</button>;
  if (/^video\//.test(file.mediaType)) return <video src={url} controls />;
  if (isText && text !== null) {
    const lines = text.split("\n");
    const long = lines.length > PREVIEW_LINES;
    return <><pre>{(open || !long ? lines : lines.slice(0, PREVIEW_LINES)).join("\n")}</pre>
      {long && <button className="text-button" onClick={() => setOpen(!open)}>{open ? "Show less" : `Show all ${lines.length} lines`}</button>}</>;
  }
  return <p>No preview for {file.mediaType}.</p>;
}

function FileRow({ file }: { file: CheckedFile }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file.blob) return;
    const created = URL.createObjectURL(file.blob);
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [file.blob]);
  return <div className="evidence-file">
    <div className="evidence-file-head"><b>{file.fileName}</b> <small>{file.mediaType} · {size(file.fileSize)}</small>
      <small className={file.status === "verified" ? "confirmed" : "failed"}>{file.status === "verified" ? "✓ unchanged" : file.status === "altered" ? "✕ changed" : "✕ missing"}</small>
      {url && <a href={url} download={file.fileName}>Download</a>}</div>
    <code title="SHA-256 of the file">{file.fileHash}</code>
    <FilePreview file={file} />
  </div>;
}

/** The files of one checked commitment, or why the check failed. */
export function EvidenceFiles({ check }: { check: EvidenceCheck }) {
  return <>
    {check.status !== "verified" && <p className="failed">{check.summary}</p>}
    {check.files?.length ? <div className="evidence-files">{check.files.map((file) => <FileRow key={file.fileHash} file={file} />)}</div> : null}
  </>;
}

/** All evidence of the open process, task by task, checked against the chain when the page opens. */
export function Evidence({ records, gateway, explorer }: { records: ExecutionRecord[]; gateway: ProcessGateway; explorer?: string }) {
  const [checks, setChecks] = useState<Record<string, EvidenceCheck>>({});
  const [run, setRun] = useState(0);
  const withEvidence = records.filter((record) => record.evidenceManifestHash);

  useEffect(() => {
    let cancelled = false;
    setChecks({});
    for (const record of withEvidence) {
      void checkRecord(gateway, record, records).then((check) => { if (!cancelled) setChecks((all) => ({ ...all, [record.txHash]: check })); });
    }
    return () => { cancelled = true; };
  }, [gateway, records, run]);

  const results = Object.values(checks);
  const verified = results.filter((check) => check.status === "verified").length;
  const files = results.reduce((sum, check) => sum + (check.files?.length ?? 0), 0);

  return <section className="panel evidence-page">
    <div className="panel-heading"><div><p className="eyebrow">Every file is downloaded and hashed again in this browser</p><h2>Evidence</h2></div>
      <div className="heading-actions"><span className="record-count">{results.length < withEvidence.length ? `Checking ${results.length + 1} of ${withEvidence.length}…` : `${verified} of ${withEvidence.length} steps verified · ${files} files`}</span>
        <button className="verify-button" onClick={() => setRun(run + 1)}>Check again</button></div></div>
    {!withEvidence.length && <p className="dashboard-note">No task of this process has evidence yet.</p>}
    {withEvidence.map((record) => {
      const check = checks[record.txHash];
      const status = check ? statusText[check.status] : null;
      return <article key={record.txHash} className="evidence-step">
        <div className="evidence-step-head">
          <h3>Step {record.step}: {record.taskLabel}</h3>
          <span className={status ? `result ${status.tone}` : "result"}>{status ? `${status.tone === "ok" ? "✓" : status.tone === "bad" ? "✕" : "!"} ${status.label}` : "Checking…"}</span>
        </div>
        <p>Signed by {(record.signers ?? [record.role]).join(" and ")} · {new Date(record.confirmedAt).toLocaleString()} · {explorer
          ? <a href={`${explorer}${record.txHash}`} target="_blank" rel="noreferrer">transaction <code>{record.txHash.slice(0, 12)}…</code></a> : <>transaction <code>{record.txHash.slice(0, 12)}…</code></>}</p>
        <p>Hash on the chain <code>{record.evidenceManifestHash}</code></p>
        {check && <EvidenceFiles check={check} />}
      </article>;
    })}
  </section>;
}
