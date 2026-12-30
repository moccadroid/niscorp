---
"@niscorp/moss": patch
---

A request of a connected assistant (`@niscorp/moss/agents`) finds out who asks with one query, where moss sent five. `initialize` and `tools/list` are 1 (they were 5), `list_editors` is 2 (it was 6), `list_reads` is 3 (it was 7), and `screen` is 3 when it has to open the assistant's shell and 2 after that (it was 7 and 6): a tool still asks again who the assistant is when it does something. When a connection was last used is written as before, at most once in five minutes: that is one query more, now sent only when it is due. Nothing is kept from one request to the next: a connection that was ended, a token that ran out or a person who may have no assistant any more is refused on the next request.

Nobody has to change anything. An action an assistant has open can no longer call the assistants' own address (`AGENTS_PATH`) from an endpoint of its own: that address answers an assistant's token alone, as the docs say, and answers `401` to anything else.
