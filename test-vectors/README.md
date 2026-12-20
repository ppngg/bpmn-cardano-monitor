# Evidence manifest v1: specification and test vectors

An evidence manifest binds one off-chain evidence file to one process step. Its SHA-256 is the
32-byte commitment stored on-chain, in the process datum field `latest_evidence_hash` and in the
`Execute` redeemer.

## Fields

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

## Canonical form

1. Take exactly the ten fields above, in the alphabetical order shown. Other fields are dropped.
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
- `verify_vectors.py`: an independent Python check written from this spec, not from the app's code.

## Checks

- `npm run test:vectors` runs the Node server code and the browser code against the vectors.
- `python test-vectors/verify_vectors.py` runs the independent Python check (standard library only).

All three implementations agree on every vector.
