# Evidence manifest: specification and test vectors

An evidence manifest binds off-chain evidence files to one process step. Version 1 holds one file and
belongs to the first contract version. Version 2 holds a list of files and is what the app writes now.
Old version 1 manifests can still be read and checked. Its SHA-256 is the
32-byte commitment stored on-chain, in the process datum field `latest_evidence_hash` and in the
`Execute` redeemer.

## Fields of version 1

| Field | Type | Meaning |
|---|---|---|
| `createdAt` | string | ISO 8601 UTC time the manifest was made |
| `fileHash` | string | SHA-256 of the evidence file bytes, 64 lowercase hex characters |
| `fileName` | string | File name as the user's browser reported it; no Unicode normalization |
| `fileSize` | integer ≥ 0 | File size in bytes |
| `mediaType` | string | MIME type; `application/octet-stream` when the browser gives none |
| `processInstanceId` | string | Process id (the thread-token policy id) |
| `schemaVersion` | integer | Always `1` |
| `stepNumber` | integer ≥ 1 | Step the task moves the process to |
| `submittedBy` | string | Role of the model: `applicant`, `reviewer`, `manager`, `archivist` |
| `taskId` | string | Task of the model, such as `submit_document` |

## Fields of version 2

`createdAt`, `files`, `processInstanceId`, `schemaVersion` (always `2`), `stepNumber`, `submittedBy`, `taskId`.
The meanings are the same as in version 1. `files` is a list with at least one entry, and each entry has
`fileHash`, `fileName`, `fileSize` and `mediaType`, in that order. The order of the files is part of the
commitment. The same content may not appear twice. `submittedBy` is the role that signs the task first.

## Canonical form

1. Take exactly the fields above, in the alphabetical order shown. Other fields are dropped.
2. Serialize as JSON with no whitespace (`JSON.stringify` in JavaScript;
   `json.dumps(…, ensure_ascii=False, separators=(",", ":"))` in Python).
   Non-ASCII characters are written as raw UTF-8, not `\u` escapes. Quote, backslash and the
   control characters with short escapes (`\b \f \n \r \t`) use them; other control characters
   use `\u00XX` with lowercase hex.
3. Encode as UTF-8. The commitment is SHA-256 of those bytes, as lowercase hex.

The evidence server accepts a manifest only if its bytes are already canonical and its fields pass
the checks above (`evidence-server/manifest.mjs`, `validateManifestText`).

## Files

- `evidence-manifest-v1.json`
  - `vectors`: manifests with their canonical text, UTF-8 length and commitment. They cover
    Unicode (NFC versus NFD give different commitments), JSON escapes, emoji, an empty file and a
    25 MiB file.
  - `equivalents`: inputs that canonicalize to a vector, such as reordered keys or an extra field.
  - `rejected`: manifest texts the server must refuse, with the reason.
  - `onChain`: the process datum CBOR and the `Execute` redeemer that carry the `basic` commitment.
- `evidence-manifest-v2.json`: the same three groups for version 2, with several files, another file
  order, a file left out, and the lists the server must refuse. The on-chain side does not change: the
  datum and the redeemer carry 32 bytes, for one file or many.
- `verify_vectors.py`: an independent Python check written from this spec, not from the app's code.

## Checks

- `npm run test:vectors` runs the Node server code and the browser code against the vectors.
- `python test-vectors/verify_vectors.py` runs the independent Python check (standard library only).

All three implementations agree on every vector.
