# Reference runs of contract version 2 on Yaci DevKit, 2026-12-27

Yaci DevKit 0.12.0, cardano-node 11.0.1, Yaci Store 2.0.7, fresh devnet, one key per role.
Validator hash before parameters: `04fb4b5d3f38ba0a7684be4df21f4b0a20006cc4e45aa17175015b3d`.

| File | Command | Result |
|---|---|---|
| `lifecycle.json` | `npm run devkit:test` | approval with a revision loop (9 transactions, 3.420801 ADA fees), rejection (5, 1.890571), withdrawal (6, 2.261939), cancellation (4, 1.508310); deposit returned in all four |
| `attacks.md`, `attacks.json` | `npm run devkit:attacks` | 32 of 32 attacks stopped: 27 by the validator, 3 by the ledger, 2 forged outputs ignored |
| `verify/*.md` | `npm run verify:devkit -- <policy id> --sod` | 81/81, 45/45, 54/54 and 35/35 checks |
| `tamper.md` | `npm run evidence:tamper` | 11 of 11 changes detected, prevented or contained (process driven through the DApp, several files in step 1) |

`tamper.md` was recorded a few hours earlier, before the cancel action was added to the contract
(validator hash `862f4ef3…`). It changes only off-chain data, and the evidence rules are the same.
