---
'@niscorp/nisc': patch
'create-nisc': patch
---

The application rulebook covers changes to existing apps, complete reads, guarded writes and recovery after failure. The package now ships worked patterns in `RECIPES.md` and verification and deployment guidance in `OPERATIONS.md`. `REVIEW.md` and the read-only reviewer in new apps distinguish change, architecture and release reviews, with findings ranked by impact and evidence. An app made earlier has its own `.claude/agents/nisc-reviewer.md`, which names parts of `REVIEW.md` that are gone: replace it as `UPGRADING.md` says.
