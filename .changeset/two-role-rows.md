---
'@niscorp/moss': patch
---

Somebody with several roles reads under the same row rules whoever asked before them.

- Before: where two roles hold a table under different row rules and as many of them, the role listed first decides (vex DESIGN.md). Moss kept the compiled policy by the set of roles, whatever their order, so for `['member', 'teacher']` and `['teacher', 'member']` the first to ask after a start, a publish or a refresh decided for both.
- Now: it is kept by the roles in their order, and each has the rules of its own first role.
- Which setup sees a difference: an app where people hold the same two roles in different orders, and those roles have different rules, as many of them, over one table. Some of those people read other rows than they happened to. An app that reads a person's roles from its database gives that read an order (`sort`, `ORDER BY`): without one the roles can come back in another order when they are read again, and that person's rows then change with it, on an open screen too.
