# pi-side changes for text tool calling (handoff)

Reference behavior, protocol and edge cases: `tool-emulation-requirements.md`. A working client half
exists as an OpenRouter extension (`text-tools.ts`); it proves the design but is not the place to
land it.

## 1. Catalog: keep tool-less models

`packages/ai/catalog/sources/openrouter.ts`, `buildOpenRouterCatalog` — replace the
`model.supported_parameters?.includes("tools")` drop with a classification: tools present → leave
`compat` unset (native), absent → `compat.toolCalling: "text"`. Keep the image/decision exclusions.

`packages/ai/catalog/providers/openrouter.ts` `finalize` — allow per-model overrides both ways
(precedent there already: `openrouter/fusion` advertises no tools but calls them natively;
`inception/mercury-2` loses tool calling in one reasoning mode).

## 2. Compat field

`packages/ai/src/providers/compat-schema.ts` — add
`toolCalling?: "native" | "text" | "none"` (default `"native"`) to
`OpenAICompletionsCompatProperties`; add it to the other chat API schemas plus
`ProviderCompatPropertyOverrides` only if they support it (a property in two schemas throws at module
load otherwise). `Model["compat"]` follows automatically. Then regenerate:
`pnpm generate:models` and `pnpm -C packages/coding-agent run generate:references`.

## 3. Transport: `packages/ai/src/api/openai-completions.ts`

- `buildParams`: in text mode send no `tools`, `tool_choice`, `parallel_tool_calls`, `functions`,
  `function_call`, and no grammar/custom-tool fields — including skipping the
  `requiresToolsWithToolHistory` `"tools": []` fallback.
- `convertMessages` (replay): assistant `toolCall` blocks are rendered as fenced `tool_call` text;
  `toolResult` messages become user messages with `<tool_result name="…" error="true">…</tool_result>`.
  Driven by the *current* model's mode, so a mid-session model switch in either direction works.
- Response: parse the streamed text (buffer from a fence opener, cap it, flush non-calls as text),
  turn calls into `toolCall` blocks with `toolcall_start/delta/end` events, keep `argumentsError` for
  malformed arguments, set `stopReason: "toolUse"` when a call was parsed and the mapped reason is
  `"stop"`, leave `"length"` alone so truncated calls fail as today. Unknown tool names are not
  filtered — let the agent loop return the "tool not found" result.

## 4. Shared protocol module

New `packages/ai/src/utils/` module exporting the instruction text + parser so the prompt and the
parser cannot drift; the coding agent imports the renderer. The extension's `instructions()` and
`parse()` in `text-tools.ts` are a tested starting point (canonical ```` ```tool_call ```` fences,
`json`-tagged fences whose body is a call, whole-message bare JSON, JSON in prose never a call).

## 5. Coding agent

`packages/coding-agent/src/core/system-prompt.ts` — with text mode, emit the protocol + catalogue of
the declared tools (`getDeclaredTools`, so hidden and mid-conversation additions follow) and drop
"Additional tools may be available."; with `"none"`, drop that line and stop promising file work in
the preamble. Plumb `model.compat?.toolCalling` in from `agent-session.ts` and rebuild on model
change. Optional: mark emulated models in `/model`.

## 6. Tests

Parser, request body (no tool fields, with native tool history present), replay in both directions,
stream end-to-end against a local SSE server (call → tool execution → second request contains
`<tool_result>`), catalog classification, prompt per mode, and unchanged native behavior.

## After it lands

Delete `text-tools.ts` and its wiring from `extensions/openrouter` (`registerTextToolCalling`,
`Catalog.toolsSupported`, the `Endpoint.supportsTools` field, and eventually the `textTools` config +
panel row — `models.json` `compat.toolCalling` replaces the override).
