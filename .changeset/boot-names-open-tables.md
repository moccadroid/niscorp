---
'@niscorp/moss': patch
---

The boot says which tables have no row rule, and which two roles of one person reach different rows.

- New, at most two lines in the log of a boot, in an app that has `behaviors`. One names the tables people hold that no behavior names, so that every row of them is theirs. The other names each two roles one person can wear whose row rules on a table differ: whoever has both is under the rules of one. Nothing is refused, and no row is read differently.
- A table that is open on purpose is said to be: `behaviors: { hours: { default: {} } }`. An empty `{}` closes the table.
- `verifyApp` answers the same as data, `rowRules: { open, clashes }`, so an app's own check can fail on a new one.
- Which setup sees a difference: an app whose check compares what a boot logs, or `verifyApp`'s `said`, with a fixed list.
