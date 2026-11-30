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

- `--outcome unsent`: moves the row to failed with `operator_settled_unsent: <reason>` and
  settles any completion owner as a proven no-send rejection. The row is never retried.
- `--outcome delivered`: acknowledges the row with the provider event id as its receipt,
  through the normal ACK and publication-evidence path. Rows that carry a final
  publication must hold their frozen admission owner; otherwise the command refuses and
  the row stays untouched (it can still be settled as `unsent`). A pending publication
  projection is replayed by the next Gateway start.
- `--ids-file`: one `id` or `id,event-id` per line (`#` comments and blank lines skipped).
- `--dry-run`: prints metadata-only row state and the planned action; writes nothing.

Each real settle logs one line with id, outcome, status, operator and reason. Message
content is never logged. Exit code is 1 if any row was refused, missing or partial.
