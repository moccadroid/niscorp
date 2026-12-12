---
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

`server.executeAsOrThrow(role, fingerprint, context, scope?)`, beside `executeAs`: it answers the same, and throws an `ExecuteAsError` where `executeAs` logs and answers `undefined`, so a caller that does not look at the answer does not carry on as if the write happened. The error's `message` is safe to show a person; `status`, `code`, `details`, `vexMessage` and `fingerprint` are for code. `executeAs` is unchanged.

**One thing to change, in an app that builds a whole `MossServer` itself without a cast** (a fake server in a test: search for `: MossServer =`, `(): MossServer =>` and `satisfies MossServer` where the object is made in place). Type checking fails there with `Property 'executeAsOrThrow' is missing in type '…' but required in type '…'`. Add `executeAsOrThrow: async () => undefined,` beside its `executeAs`, or the same function where its `executeAs` answers something. Nothing changes at run time. `UPGRADING.md` in `@niscorp/nisc` has the entry.
