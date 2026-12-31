# Security

mongoose-agent-tools sits between an AI model and your database, so security reports matter a lot.

## Reporting a problem

Please report privately through [GitHub security advisories](https://github.com/Shudh1999/mongoose-agent-tools/security/advisories/new), not in a public issue. Include the model config and the tool input that gets past a rule. I aim to reply within 3 days.

## What counts

- Reading a field listed in `hidden` or declared `select: false`
- Reading or changing documents outside the `scope`
- Running code on the server (`$where`, `$function`, `$accumulator`) or reading other collections
- Deleting documents, dropping collections or databases, or writing with `$out` or `$merge`
- Changing a field that is not in `writable`, or writing when writes are off

## Design rules

- The library has no delete, drop or bulk-write code path, and no option to add one.
- Every check runs in code on each call. Nothing relies on the prompt or on the model behaving well.
- Unknown operators and stages are refused (allowlist), not filtered.
