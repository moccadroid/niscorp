---
'@niscorp/moss': patch
---

A read with a `semantic` filter works in a moss app: `NiscRuntime` takes an optional `embed`, the app's function that turns a text into an embedding, and hands it to the query engine (vex's option of that name). Before, such a read always failed with `requires an embed function`, because an app had nowhere to give one.

**What to change:** nothing. To search by meaning, keep the embeddings in a pgvector `vector` column, filter an entry on it with `{ semantic: { field, query } }`, and set `embed: (text, dimensions) => …` in your runtime. The caller's row rules narrow such a read as they narrow any other. `DOCS.md` has an example under `NiscRuntime`.
