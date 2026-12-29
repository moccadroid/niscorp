---
"@niscorp/moss": patch
---

New: a connected assistant can send files, where the app says which.
- `uploads` of `createAgents` names the kinds of file the app takes, each with `begin`, which answers where one file goes, and `finish`, which looks at what came and says what it became. The assistant then has two more tools, `send_file` and `file_sent`. It sends the file itself, straight to that address: no file passes through a call.
- What was sent is in the list of what it changed, once, however often the assistant asks.
- The roles of the assistant are read again for each file, and a connection that ended does nothing more.
- Left out, nothing changes: the tools are not there, and the instructions an assistant is given are the same.
- Exported with it, as types: `UploadKind`, `UploadFile`, `UploadBy`, `UploadTarget`, `Uploaded`.
