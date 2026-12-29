# BPMN Cardano Process Monitor

Research MVP for linking each supported BPMN task execution to a Cardano eUTxO state transition and binding off-chain evidence to that transaction through a cryptographic commitment.

## What is implemented

- Document-approval choreography with review decision, revision loop, rejection and withdrawal; the app draws the BPMN diagram and marks the current step.
- Multi-purpose Aiken validator with a one-shot thread-token policy and authenticated process-state transitions.
- Tasks that need two signatures: Approve and Reject (reviewer and manager), Archive (archivist and manager).
- A deposit of exactly 3 ADA. Closing a finished process burns its token and returns the deposit in one transaction.
- Cancelling: the depositor and the manager can together stop an unfinished process. The deposit is returned the same way.
- Several evidence files per task under one on-chain hash, and an Evidence page that shows and re-checks them.
- Initial-state validation at mint time, including fixed hash lengths, initial state, initial step, and empty evidence commitment.
- Explicit transition, signer, evidence, immutable-field, value-preservation, and single-continuing-output checks.
- Deterministic evidence manifests and SHA-256 commitments in the browser prototype.
- Monitoring dashboard, enabled-task execution, confirmation history, and evidence hashes.
- Persistent simulation gateway for demonstrations without test ADA or chain infrastructure.
- 77 Aiken checks covering creation, every legal transition, closing, cancelling, and independent security failures.
- TypeScript unit tests for process transitions and evidence commitments.
- CIP-30 Preview-wallet connection and network validation.
- CIP-57 blueprint parameter application and datum/redeemer encoding.
- Provider-backed creation and transition transaction builders with collateral,
  required signers, submission, and confirmation polling.
- Browser-native Koios queries/evaluation without the Node-oriented Mesh
  provider bundle.

The simulation gateway is intentionally labelled in the UI. A separate Cardano
gateway implements the real Preview transaction path. Live submission still
requires a user-controlled CIP-30 wallet, Preview test ADA, and collateral.

## Run

```powershell
npm install
npm test
npm run build
npm run dev
```

Open the URL printed by Vite. Create a process and follow one of these paths:

1. Submit → Start review → Approve → Archive → Close
2. Submit → Start review → Request revision → Resubmit → Start review → Approve → Archive → Close
3. Submit → Start review → Reject → Close
4. Submit → Start review → Request revision → Withdraw → Close

Before the end, the depositor can press **Cancel process**; the manager signs second.

## Validate the contract

```powershell
npm run onchain:check
npm run onchain:build
```

`aiken build` produces `onchain/plutus.json`, the CIP-57 blueprint consumed by
the Cardano transaction builder.

## Phase 1 security model

The validator in `onchain/validators/process.ak` is parameterized by a seed
`OutputReference` and a fixed token name. Its script hash serves both as the
process-token policy ID and the process address credential.

At creation time, the minting handler requires:

- consumption of the unique seed UTxO;
- exactly one asset name and quantity one under the policy;
- exactly one output carrying the token;
- that output to be controlled by the same script;
- exactly 3 ADA beside the token, and the signature of the depositor named in the datum;
- four different 28-byte role keys;
- a `Draft`, step-zero inline datum with 32-byte instance/model identifiers;
- an empty initial evidence commitment.

At transition time, the spending handler requires:

- the input to carry exactly one authenticated process token;
- no minting or burning of that token;
- a transition allowed by the fixed process state machine;
- the signature of every role the task requires;
- a 32-byte evidence commitment exactly when the task requires evidence;
- exactly one continuing output selected by address and token, never index;
- unchanged identifiers, model hash, participant keys, and locked value;
- an increment of exactly one step and the exact expected successor state.

In an end state (archived, rejected or withdrawn) the depositor can close the process. That
transaction must burn the token and pay at least 3 ADA back to the depositor. The history stays on the chain.
In any earlier state the depositor and the manager can cancel it together, with the same burn and return.

## Real-chain transaction shape

For each task transaction:

1. Query the current script UTxO for the process instance.
2. Decode its inline `ProcessDatum`.
3. Build the next datum and `Execute` redeemer from the selected transition.
4. Consume the script UTxO with collateral.
5. Attach the compiled validator from `plutus.json`.
6. Create exactly one continuing output at the same script address with the same value.
7. Require the signature of each role; a half-signed transaction waits on the evidence server for the second person.
8. Submit through Yaci DevKit or Preview and wait for confirmation.
9. Project the confirmed transaction into the history store.

## Preview prerequisite

Connect a CIP-30 wallet on Preview, fund it with test ADA, and configure an
ADA-only collateral UTxO.

## Local devnet (Yaci DevKit)

The app also runs against a private Yaci DevKit devnet: a real cardano-node with one-second blocks,
and Yaci Store as the indexer. In the wallet menu, choose **Yaci DevKit (local devnet)**. Each role
gets its own throwaway devnet key, and **Fund from DevKit** tops it up from the devnet faucet.
`npm run devkit:test` runs the full lifecycle on a running devnet, and `npm run verify:devkit --
<policy id>` verifies it.

## Security boundary

This is a thesis prototype, not audited production software. Before mainnet, add a unique process state token or another authenticated instance identity, comprehensive validator transaction tests, rollback-aware indexing, encrypted evidence storage, independent review, and a security audit.

## Evidence note

Evidence bytes remain off-chain. A matching digest proves that the retrieved bytes and manifest match the recorded commitment; it does not prove that the evidence is factually true.

## Off-chain evidence store

Evidence files and their manifests are kept off-chain in a small content-addressed server
(`evidence-server/server.mjs`, no dependencies). Only the manifest hash goes on-chain.

```powershell
npm run evidence:server   # http://127.0.0.1:8787, files in ./evidence-data
npm run dev               # in a second terminal
```

| Route | Body |
| --- | --- |
| `PUT/GET /blobs/<sha256>` | raw evidence file bytes, keyed by `manifest.fileHash` |
| `PUT/GET /manifests/<sha256>` | exact canonical manifest JSON, keyed by the on-chain manifest hash |

The server refuses any upload whose bytes do not hash to the key. Settings: `EVIDENCE_PORT`,
`EVIDENCE_DIR`, `EVIDENCE_MAX_BYTES`, `EVIDENCE_ORIGINS` (CORS). The app reads `VITE_EVIDENCE_URL`.
Add `evidence-data/` to `.gitignore`.

**Write path.** When a task carries evidence, both gateways upload the file and manifest *before*
building the transaction, so the ledger never commits to evidence that was not stored. If a
transaction then fails, the uploaded objects are orphaned but harmless.

**Verify path.** "Verify evidence" in the history panel:

1. reads the committed manifest hash from the ledger (Cardano mode: the inline datum of the state
   output of that record's transaction, via Koios `tx_info`; simulator: local history);
2. downloads the manifest (bypassing the browser cache) and checks it hashes to that value, is a
   canonical manifest, and is bound to this instance, step and task;
3. downloads every file the manifest lists, re-hashes it, and compares hash and size.

Outcomes: verified, file/manifest tampered, wrong step binding, file/manifest missing, store offline.
The store is never trusted; all hashing happens in the browser.

Code: `src/evidence/store.ts` (`EvidenceStore` interface, `HttpEvidenceStore`, `MemoryEvidenceStore`),
`src/evidence/verify.ts`, `src/components/History.tsx`. An IPFS or S3 adapter only needs to
implement `EvidenceStore`.

## Process database (PostgreSQL)

With `DATABASE_URL` set, the evidence server also keeps a PostgreSQL record of every process,
transition, manifest, file and integrity check. Files still live on disk under their hash; the
database holds their metadata and the exact manifest bytes. The chain stays the authority: the
server fills `processes` and `transitions` by reading Koios itself, and verification always
re-hashes against the datum, so no database row can make tampered evidence pass.

Setup on Windows (PowerShell), once:

```powershell
# PostgreSQL 16+: https://www.postgresql.org/download/windows/ (or: docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:16)
psql -U postgres -c "CREATE DATABASE bpmn_evidence"
npm install
```

Each session:

```powershell
$env:DATABASE_URL = "postgres://postgres:<password>@localhost:5432/bpmn_evidence"
npm run evidence:server     # applies migrations, imports manifests already on disk
npm run dev                 # second terminal
```

| Route | Purpose |
| --- | --- |
| `POST /processes/<policyId>/sync` | Server reads the token's transactions from Koios and upserts the process and its transitions in one DB transaction; matching manifests become `confirmed`. |
| `GET /processes`, `GET /processes/<policyId>` | Processes, and one process with each transition, its evidence and the latest check. |
| `POST /verifications` | Logs one integrity check (the History panel does this after each Verify). |

The monitor syncs automatically when a new step appears in Cardano mode ("Process database" bar in
the history panel, with a "Sync now" button), and each history entry shows whether its evidence is
confirmed, still only stored, or never received.

Tables (source of truth: `evidence-server/migrations/001_init.sql`): `processes`, `transitions`,
`evidence_manifests` (canonical bytes; a CHECK enforces `sha256(canonical_bytes) = manifest_hash`),
`evidence_files`, `verification_runs`, `sync_checkpoints`, and the view `evidence_audit` (every
evidence-bearing transition with what the store holds for it). Manifests not committed by a confirmed
transaction within 24 hours are marked `orphaned`, never deleted.

Useful queries for the evaluation chapter:

```sql
SELECT * FROM evidence_audit ORDER BY policy_id, step;
SELECT result, count(*) FROM verification_runs GROUP BY result;
SELECT task_id, count(*), avg(fee_lovelace) / 1e6 AS avg_fee_ada FROM transitions GROUP BY task_id;
```

Database tests run when `TEST_DATABASE_URL` points at a PostgreSQL admin connection (each run creates
and drops its own database): `$env:TEST_DATABASE_URL = "postgres://postgres:<password>@localhost:5432/postgres"; npm test`.

### Specifications

- `evidence-server/bpmn-model.mjs` defines the supported BPMN subset, the model hash and
  the mapping from tasks, lanes and the gateway to states, redeemers and role keys.
  `npm run model:check` reports any BPMN element outside the subset, and
  `npm run model:compile -- <file.bpmn>` compiles any model in the subset into its transition table.
- `onchain/validators/process.ak` defines each validator action
  with its datum, redeemer, signer, output and value rules, and the forbidden shapes.
  `onchain/validators/process_test.ak` holds the tests.

### Invalid-transaction experiment

`npm run devkit:attacks` (devnet running) submits 32 hostile transactions to Yaci DevKit and
records which layer stopped each one.

### Rollbacks and confirmation depth

Every sync compares the stored transitions with the chain's current answer. A transition the
chain no longer has (rolled back, or its step now held by another transaction) moves to
`orphaned_transitions`, and the evidence it confirmed goes back to `stored`. Each sync also
records the chain tip and the security parameter k. Each transition is then reported as
`included` (below `CONFIRMATION_DEPTH` blocks deep: default 10 on Preview, 3 on DevKit),
`confirmed`, or `immutable` (deeper than k), as of that sync. The History screen's database bar
shows the depth of the latest step and lists any rolled-back steps.

### Evidence manifest test vectors

`test-vectors/` holds the manifest specification (`README.md`) and the test vectors
(`evidence-manifest-v1.json`, `evidence-manifest-v2.json`). Run `npm run test:vectors` to check them against the server and
browser code. Run `python test-vectors/verify_vectors.py` for an independent Python check.

### Transaction times

`npm run timing:payments` measures plain payments on Preview, and `npm run timing:report` compares the DApp's own
transactions with them. The app records its times in `evidence-data/timings.jsonl`.

### Integrity check, tamper experiment and BPMN model (evaluation)

| Command | What it does |
| --- | --- |
| `npm run evidence:check -- <policy-id> [--network devkit] [--out INTEGRITY.md]` | Reads the process fresh from the chain, compares it with the database, re-hashes every manifest and file, and logs each result in `verification_runs` (`checked_by = 'server'`). Also a button ("Server integrity check") in the history panel. |
| `npm run evidence:tamper -- <policy-id> [--network devkit] [--out TAMPER_EXPERIMENT.md]` | Copies the real evidence into throwaway databases and folders, applies 10 attacks one at a time (11 when a step has several files) (file altered, replaced, deleted; manifest edited in the database, by an admin, deleted, edited on disk only; database repointed, forged, step deleted) and reports each outcome. The live data is not touched; temporary databases are dropped. |
| `npm run model:check` | Prints the SHA-256 hash of each model file and checks it against the implemented transitions (`src/domain/transitions.json`). |

Both evidence commands need the same `DATABASE_URL` as the server (the tamper experiment also needs
permission to create databases, which the default `postgres` user has). DevKit processes sync and
check with `?network=devkit` / `--network devkit` (Yaci Store at `YACI_STORE_URL`, default
`http://localhost:8080/api/v1`).

**Model hash.** New processes commit to the SHA-256 of the exact bytes of
`models/document-approval-choreography-v2.bpmn` (`PROCESS_MODEL_HASH`, checked by a test). The file opens in
a BPMN modeller that supports choreographies (e.g. chor-js). Any re-save changes the hash, including a
change of line endings, so copy it byte for byte. Processes created before the file existed (the
2026-12-17 Preview and DevKit runs) carry the placeholder hash `f7a3b98c…`, which the database
registers as a placeholder model (`process_models` view).

## Demonstration mode and experiment mode

By default the app runs in **demonstration mode**: after connecting, each wallet sees only the tasks of
its own role in the process ("You are signed in as reviewer"), or "Nothing to do for you right now" while
another role is due. A wallet that holds no role gets a read-only view. Open the app as
`http://localhost:5173/?experiments` (or set `VITE_EXPERIMENTS=1`) for **experiment mode**, which adds the
dry-run switch, the "switch account" hints and the wrong-wallet negative test (W1/W2).
