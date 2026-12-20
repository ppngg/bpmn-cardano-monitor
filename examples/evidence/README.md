# Example evidence files

Synthetic files that show that the evidence pipeline is independent of the file type. They are
not real data.

| File | Media type | What it stands for |
|---|---|---|
| `delivery-photo.jpg` | `image/jpeg` | A photo taken when a task is performed (here: a parcel at delivery). |
| `delivery-telemetry.csv` | `text/csv` | A 10-minute GPS and sensor log at 1 Hz (600 readings): position, speed, acceleration, temperature and power use. |

A continuous stream of readings is committed the same way as any other evidence: the readings
recorded during one task are collected into one file, the file is hashed into the task's
manifest, and only the manifest hash goes on-chain. `evidence-server/evidence-types.test.mjs`
runs both files through the evidence server and the browser verifier and checks that a change to
a single byte or a single reading is detected.
