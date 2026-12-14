# @hargeness/provider-openrouter

A Node.js ESM Provider for Hargeness. Construct `openRouter({ apiKey, models, priceCaps, only, ignore })` in a trusted host. Select one explicitly listed model slug per route. Configure decimal string caps for prompt and completion per million tokens, request and image in USD. Optional supplier lists must be non-empty and disjoint. The host must authorize transfers and reserve funds independently.

Supports text, references, function tools and JSON or streaming Chat Completions. Each request requires zero data retention, denies data collection, disables storage and upstream fallbacks and requires parameter support. Check model and supplier availability before use. Opaque tool continuations are local to a Provider instance, run and prefix. Keep handles and keys out of persisted history.

The [final usage chunk](https://openrouter.ai/docs/api_reference/streaming#the-final-usage-chunk-chat-completions) may repeat the terminal choice with a content-free delta. It contributes usage only. A missing `[DONE]` invalidates the stream, even if the provider already reported a charge.

Use `generationUsage(apiKey, generationId, signal)` only for an explicit lookup of a recorded generation. When present, the generation model and provider name are returned as `actualModel` and `supplier`. Verify the receipt against the original attempt before settling it. Requests may incur charges. See the [integration guide](https://github.com/oz-coden/Hargeness/blob/main/docs/services.md).
