---
summary: "CLI reference for `openclaw deliveries` (settle stuck outbound queue rows offline)"
read_when:
  - A delivery queue row is stuck and keeps being re-inspected or retried
title: "deliveries"
---

# `openclaw deliveries`

Operator tools for the outbound delivery queue. These commands are **offline only**:
stop the Gateway first. They refuse to run while a Gateway owns the state directory.

## `deliveries settle`

Permanently settles rows without sending anything.

```bash
openclaw deliveries settle --id <uuid> --outcome unsent --reason "<why>" [--dry-run] [--json]
openclaw deliveries settle --ids-file rows.txt --outcome delivered --reason "<why>" [--dry-run]
openclaw deliveries settle --id <uuid> --outcome delivered --event-id '<provider event id>' --reason "<why>"
```

- `--outcome unsent`: moves the row to failed with `operator_settled_unsent: <reason>`.
  It is a proven no-send rejection only when nothing was started (no platform send
  attempt recorded). If a send may have started, the row is still settled and never
  retried, but its outcome is recorded as **unknown** (row, completion owner and audit
  terminals), and no channel adapter cleanup runs. Check the provider before relying on it.
  A row that already carries a staged settlement is handled conservatively: one that still
  needs adapter cleanup is refused ("finish through the Gateway"); one without it is
  finished with its earlier error kept (your `--reason` is then not recorded in the row).
  `--dry-run` shows whether a staged settlement exists.
- `--outcome delivered`: acknowledges the row with the provider event id as its receipt,
  through the normal ACK and publication-evidence path. Only single-payload rows are
  accepted. Rows that carry a final publication must hold their frozen admission owner;
  otherwise the command refuses and the row stays untouched (it can still be settled as
  `unsent`). A pending publication projection is replayed by the next Gateway start. If the
  ACK itself fails after the completion owner was told "sent", the row is moved to failed
  and the command reports `partial`; do not start the Gateway until you have inspected it.
- `--event-id`: valid only with `--outcome delivered` and exactly one `--id` (no
  `--ids-file`). Shape rules: Matrix `$<opaque id>`, Slack a message ts like
  `1700000000.000100`, other channels any non-empty id without whitespace. Beyond that
  shape the id is trusted exactly as given; it is not checked against the provider.
- `--ids-file`: one `id` or `id,event-id` per line (`#` comments and blank lines skipped).
  Use it for several `delivered` rows, each with its own event id.
- `--dry-run`: prints metadata-only row state and the planned action; writes nothing.
- `--reason` is recorded in the row and may be shown to downstream owners and logs; keep
  it free of secrets and message content.

"Offline" means no Gateway owns the state directory. A paused Gateway is not stopped: it
still holds the state, so stop the process completely before settling, and start it again
only after the results are reviewed.

Each real settle logs one line with id, outcome, status, operator and reason. Message
content is never logged. Exit code is 1 if any row was refused, missing or partial.
