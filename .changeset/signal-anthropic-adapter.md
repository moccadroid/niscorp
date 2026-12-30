---
"@niscorp/signal": patch
---

`createSignal('anthropic')` now works: Claude over Anthropic's own Messages API, with text, streaming, tools, images, output schemas, reasoning effort and the prompt cache. It needs `@anthropic-ai/sdk` beside signal and `ANTHROPIC_API_KEY`. Nobody has to change anything: until now every call on this provider threw `Anthropic adapter is not yet implemented`.

What `describe()` says about the provider changes with it. The default model is `claude-haiku-5-5` (it was `claude-sonnet-4-20250514`), measured with the probe, and `nativeJsonMode` is `false`, as the API has no such mode.

The API takes no `temperature`, `topP`, `seed` or `json_object` response format: a request with one of them fails with `E_VALIDATION_FAILED` before anything is sent. A refusal by Anthropic's safety checks has the finish reason `content_filter`. `scripts/probe-model.ts` measures Anthropic's models too.
