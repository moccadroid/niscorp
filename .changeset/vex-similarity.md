---
'@niscorp/vex': patch
'@niscorp/loom': patch
---

A query can answer how near each row is to what a `semantic` filter asks for: `compute: { nearness: { similarity: 'photo.embedding' } }` is the cosine similarity to the text of the one `semantic` filter on that column. With it an app can show only the rows close to the best match, which a fixed `minScore` cannot say. It also works inside an aggregate (`max: { similarity: … }`), and Loom's query editor knows it.

An aggregate without `groupBy` (`count`, `max`) now works with a `semantic` filter. Before, Postgres refused it, because vex added its nearest-first order.

The default nearest-first order always uses the text of the query's own `semantic` filter. Before, where a `$context` and a `$scope` text had the same key name, and the `$scope` one stood in an `exists`, a `case` or a subquery, rows were ordered by that other text.

**What to change:** nothing. An app that handles every case of the `ComputeExpression` type gets one more. The vex grammar goes from 0 to 1 with nothing to rewrite: a server still on an older version refuses documents saved by this one.
