---
'@niscorp/tide': patch
'@niscorp/moss': patch
'@niscorp/vex': patch
'@niscorp/nisc': patch
---

Docs only. tide's `DOCS.md` has a recipe for a write that owes a notification: the write and an owed row in one vex batch, a signal after the commit and at every start, and a serial reflex that sends what is still owed. moss's "Reacting to writes" says which writes it does not hear: one made through `executeAs`, one that went around the app's entries, and one whose process stops right after the commit. vex's "The write observer" says whose writes `mutations.onWrite` hears: those of the handler it is given to, and no others. nisc's `REVIEW.md` counts three more things: a write through `executeAs` whose answer is not read, a status change whose `where` does not name the old status, and a job that reads a list with a fallback to an empty one.
