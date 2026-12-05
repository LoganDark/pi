# Requirements: text tool calling (tool emulation) for models without native tool support

Status: proposal. Author: assistant in a `/openrouter` extension session. Target repo: `pi`
(`/Users/LoganDark/Documents/Projects/pi`). No code has been written for this; the requirements
below are the deliverable.

## 1. Problem

pi's OpenRouter catalog drops every model whose `supported_parameters` lacks `tools`
(`packages/ai/catalog/sources/openrouter.ts`, in `buildOpenRouterCatalog`; the comment reads "Only
include models that support tools"). 49 of the 472 chat models in the live listing are dropped this
way, e.g. `cognitivecomputations/dolphin-mistral-24b-venice-edition` (served only by `venice/fp16`).

Adding such a model through `models.json` is not enough. Verified end to end (temporary agent dir,
model added under `providers.openrouter.models`):

```
$ pi -p 'Reply with exactly: hello' --model cognitivecomputations/dolphin-mistral-24b-venice-edition
404: {"message":"No endpoints found that support tool use. Try disabling \"read\". ...",
      "metadata":{"routing_funnel":[{"step":"Initial Endpoints","endpoint_count":1}],
                  "failed_routing_step":"Filter by Tool Compatibility"}}     exit=1

$ pi -p 'Reply with exactly: hello' --model ... --no-tools
Hello! How can I assist you today?                                      exit=0
```

So the request shape is the blocker, not the stop reason: streaming that model yields
`finish_reason: "stop"` / `native_finish_reason: "stop"`, `mapStopReason` maps it to `"stop"`, and
`agent-loop.ts` ends the turn normally when an assistant message carries no `toolCall` blocks. pi
already behaves correctly for text-only replies.

## 2. Goal

A model that cannot call tools natively becomes usable as an agent model by emulating tool calls in
text:

1. pi never sends `tools` (or any sibling tool field) to such a model.
2. pi tells the model, in the system prompt, exactly how to call tools and what tools exist.
3. pi parses those text calls into real `ToolCall` content blocks, so execution, transcript,
   TUI rendering, abort handling, truncation handling and the agent loop are unchanged.
4. Tool results go back to the model as text, not as `role: "tool"` messages.
5. The behavior is per model, honored on replay, and survives a model switch inside one session.

Non-goals: making the model good at this; supporting every possible ad-hoc format a model invents;
codemode/nested tool calls inside emulated calls; improving prompt quality for weak models beyond the
protocol text.

## 3. Scope of the change

Three layers, in this order:

| Layer | Change |
|---|---|
| `packages/ai/catalog/sources/openrouter.ts` | Stop dropping tool-less models; mark them `toolCalling: "text"` |
| `packages/ai` transport | compat field, prompt protocol export, stream parser, replay rendering |
| `packages/coding-agent` | system-prompt sections for text mode; visibility of the mode in the model picker |

The OpenRouter extension in `~/.pi/agent/extensions/openrouter` needs no change; it renders whatever
the model registry contains and only rewrites `provider` / `service_tier`.

## 4. Configuration surface

Add one compat field, available in `models.json` and in the generated catalog:

```ts
toolCalling?: "native" | "text" | "none"   // default: "native"
```

- `"native"`: today's behavior, no change.
- `"text"`: omit tool fields from requests, parse emulated calls, render results as text.
- `"none"`: chat-only. Omit tool fields, do not advertise the protocol, do not parse. For models that
  cannot follow the protocol either.

Implementation notes, all verified in the current source:

- Compat schemas live in `packages/ai/src/providers/compat-schema.ts`. Adding a property to more than
  one API's compat schema **throws at module load** unless it is also added to
  `ProviderCompatPropertyOverrides` (see `mergeCompatProperties`). Add `toolCalling` to
  `OpenAICompletionsCompatProperties` (required, phase 1) and, if other APIs get support, to theirs
  plus the overrides object.
- `Model<TApi>["compat"]` in `packages/ai/src/types.ts` is derived per API; no manual type edit.
- `docs/models-configuration.md` is generated (`pnpm -C packages/coding-agent run generate:references`)
  and `packages/coding-agent/test/references.test.ts` fails when it is stale. Regenerate; do not hand
  edit.
- The generated catalog (`packages/ai/src/providers/data/*.json`, `*.models.ts`) comes from
  `pnpm generate:models` (`catalog/generate.ts --strict`), validated by
  `scripts/check-model-data.ts`. The new field must survive generation and validation.

## 5. Catalog

In `buildOpenRouterCatalog` (`packages/ai/catalog/sources/openrouter.ts`):

- Replace the `supported_parameters.includes("tools")` drop with a classification:
  `tools` present → `"native"` (leave `compat` unset); absent → `toolCalling: "text"`.
- Keep the existing exclusions for image-only / decision models; they are handled by other listings.
- Allow overrides in `packages/ai/catalog/providers/openrouter.ts` (`finalize`, via `mergeCompat`) for
  models whose metadata lies. There is already precedent in that file: `openrouter/fusion` "metadata
  does not advertise tools, but the alias resolves to a concrete model that can invoke caller tools",
  and `inception/mercury-2` disables tool calling in one reasoning mode. Expect both directions
  (advertised-tools-but-broken → `"text"`, advertised-no-tools-but-native → `"native"`).
- `models.json` compat must win over the catalog value (compat overrides already merge last).

Result: these models appear in `/model` and in the `/openrouter` panel. Their endpoints, prices and
tiers load as usual (`GET /models/{id}/endpoints` works for them; `venice/fp16` is $0.20/$0.90 per
1M, fp16, no service tier, ZDR-eligible with `safety_retention: false`).

## 6. Protocol (normative behavior)

Exact wording may be tuned, but the wire behavior below is what the parser must implement.

### 6.1 Outbound: what the model sees

When `toolCalling === "text"`, the request must contain **none** of: `tools`, `tool_choice`,
`parallel_tool_calls`, `functions`, `function_call`, and none of the grammar/custom-tool fields
(the `params.tools` conversion in `buildParams`, including its grammar/custom-tool branches, must not
run). This includes the compat case
`requiresToolsWithToolHistory`, which normally sends `"tools": []`; text mode must not send it.
Note: `before_provider_request` extension hooks run after payload construction; an extension that
re-adds `tools` will still produce OpenRouter's 404. Document that; do not try to defeat the hook.

System prompt: the coding agent adds a section describing the protocol and the current tool
declarations. The text itself must come from `packages/ai` (one source of truth with the parser), e.g.
an exported `renderTextToolInstructions(tools)` returning the protocol plus a compact catalogue
(`name`, one-line description, JSON Schema of parameters) for the **declared** tools from
`getDeclaredTools(messages)` — i.e. respecting `prepareLoadout` hidden declarations and
mid-conversation `toolsAdded` system messages.

Protocol (canonical form):

````text
<tool_calling>
This model has no native tool calling. To call a tool, end your answer with one fenced block per
call:

```tool_call
{"name": "read", "arguments": {"path": "src/index.ts"}}
```

- "arguments" must be a JSON object matching the tool's parameters.
- Emit a block only when you need the tool; then stop and wait. The result arrives as
  <tool_result name="read">…</tool_result>, with error="true" when it failed.
- You may emit several blocks in one answer; they run in order.
- Never invent tools. If you need something the tools cannot do, say so.
</tool_calling>
````

### 6.2 Result rendering back to the model

Tool results become user-role text blocks, one per result:

```text
<tool_result name="read" error="false">…text…</tool_result>
```

- `error="true"` when `isError`; keep the existing error text (argument validation, unknown tool,
  aborted, truncated).
- Image results: attach as user image parts when `model.input` includes `image`, else a text
  placeholder — same policy as the native path's `(see attached image)`.
- Replay uses exactly this form, so the model sees a consistent history (see 6.4).

### 6.3 Parsing the response

`parseTextToolCalls(text)` (in `packages/ai/src/utils/`, next to `json-parse.ts` and
`streaming-json.ts`) returns ordered calls plus the remaining text. Accept:

1. Fenced blocks tagged `tool_call` (case-insensitive; tolerate surrounding whitespace).
2. Fenced blocks tagged `json` whose body is a single object with a string `name` and an object
   `arguments`. This is tolerated because weak models drop the tag; do **not** treat arbitrary
   `json` fences with other shapes as calls.
3. A whole-message body that is bare JSON (object with `name`/`arguments`, or an array of such, or
   `{"tool_calls": [...]}`), i.e. the message is nothing but the call.
4. JSON inside prose is text, never a call.

Per call, produce a `ToolCall`:

- `name`: the string from JSON. Do not filter against the declared set; an unknown name must reach
  `validateToolArguments` / the agent loop so the model gets a "Tool not found" tool result and can
  correct itself (`agent-loop.ts` never throws for tool failures).
- `arguments`: parsed object; when the body has a recognizable `name` but arguments are not valid
  JSON or not an object, emit `arguments: {}` plus `argumentsError` describing the problem and the
  received text, exactly as `parseToolCallArguments` does today (`packages/ai/src/utils/json-parse.ts`,
  field documented in `packages/ai/src/types.ts`). `validateToolArguments` already turns it into a
  corrective error result.
- `id`: unique and stable for the message, e.g. `textcall_<sequence>`; ids end up in transcript and in
  `tool_call_id` bookkeeping.
- The exact emitted substring must be preserved for replay. Add an optional field on `ToolCall` (e.g.
  `rawText?: string`) rather than re-serializing `JSON.stringify(arguments)`; models are sensitive to
  their own formatting and JSON round-tripping loses key order/whitespace.

Stop reason: when at least one call was parsed and the mapped stop reason is `"stop"`, set
`stopReason: "toolUse"` so the loop executes the calls and continues. If the mapped reason is
`"length"`, keep `"length"`: `agent-loop.ts` then fails the batch with the truncation message, which
is the correct outcome for a cut-off call.

### 6.4 Replay (mixed sessions)

Rendering is driven by the **current** model's `toolCalling`, not by how the blocks were produced, so:

- text model → text model: assistant `toolCall` blocks replay as the `rawText` fenced block(s);
  `toolResult` messages replay as `<tool_result>` user text.
- native → text (model switched mid-session): the same, using `rawText` when present and a canonical
  fenced block built from `name` + `arguments` otherwise.
- text → native: unchanged native rendering (`tool_calls` + `role: "tool"`), which is what exists
  today in `packages/ai/src/api/openai-completions.ts` (`convertMessages`, the `toolResult` branch).

Implement in `convertMessages` next to the existing branches; do not fork the transcript pipeline.

### 6.5 Streaming and UI

Streamed text is consumed by the parser incrementally:

- Text that cannot start a call is emitted as `text_delta` as today.
- From a fence opener, buffer until the fence closes (or the stream ends). Cap the buffer (e.g.
  64 KiB) and flush it as text when exceeded or when the body is not a call.
- On a complete call, close the open text block, then emit `toolcall_start` / `toolcall_delta` /
  `toolcall_end` for each call so the TUI renders an ordinary tool row and `tool_execution_*` events
  follow unchanged. Never emit the same content both as text and as a call.
- Unclosed fence at end of stream: flush as text, no call.
- `flagOpenRouterEmptyStop` must not fire for a turn whose only output was a parsed call (a
  `toolCall` block counts as visible output already, so this holds as long as text is not blanked
  without a call).

Multiple calls per message, parallel/sequential execution, `serializes`, abort, `terminate`, token
accounting and cost are all inherited unchanged.

## 7. Coding agent

- `packages/coding-agent/src/core/system-prompt.ts`: `buildSystemPromptSections` must know the mode.
  Callers already rebuild the prompt when tool selection changes (`agent-session.ts`
  `_rebuildSystemPrompt`, `getActiveToolNames`), so the catalogue stays current.
  - text mode: emit the protocol section + catalogue from `renderTextToolInstructions`; drop
    "Additional tools may be available."; keep the per-tool guideline bullets that still apply.
  - none mode: `(none)` with no "Additional tools may be available." and no protocol; the preamble
    ("Help users inspect files, run commands, and modify code.") is misleading and should be
    reworded or replaced for tool-less sessions.
  - Today's tool-less prompt is `(none)` + "Additional tools may be available." with that preamble
    (verified from a `--no-tools` session transcript): that is the wart this item fixes.
- Plumb the model (or just `model.compat?.toolCalling`) into the prompt options. It must follow a
  model switch, like thinking level does.
- Optional UX: mark emulated models in `/model` and in `/openrouter`'s panel (`text tools`), so a
  user knows why tool rows look different. No extension change is required for the routing itself.

## 8. Interaction with existing behavior

- `--no-tools` / `settings.defaultTools` still work and are orthogonal: they select *which* tools
  exist; `toolCalling` only selects *how* they are offered.
- Empty-response retry (`retryProviderRequest` + `flagOpenRouterEmptyStop`): an emulated call must not
  be retried as an empty response; a turn that emits prose only must still end normally.
- Compaction, subagents, RPC/print modes, cost accounting: unaffected because they see ordinary
  `ToolCall` blocks.
- No turn cap exists in the agent loop today; a weak model can loop. Do not add a global cap for this
  feature; if a guard is wanted, make it an emulation-specific option (default off) and document it.

## 9. Tests (required)

Deterministic, no network. Existing precedent for a fake upstream: `node:http` + SSE in
`packages/ai/test/openai-completions-thinking-as-text.test.ts`,
`packages/ai/test/anthropic-eager-tool-input-compat.test.ts`.

- Parser unit tests (`packages/ai/test/`): canonical fence; `json`-tagged fence; bare whole-message
  JSON; array of calls; `{"tool_calls": [...]}`; JSON in prose not a call; unclosed fence; several
  calls with prose between; malformed arguments → `argumentsError` + `{}`; unknown tool name survives;
  CRLF; size cap; text preserved byte-for-byte in `rawText`.
- Request builder: text mode sends no `tools`/`tool_choice`/`functions`/`parallel_tool_calls`, even
  with `requiresToolsWithToolHistory` set and with native tool calls in the transcript; native mode
  unchanged.
- Replay: text-mode rendering of assistant calls + `<tool_result>` blocks; native-mode rendering
  unchanged; both directions of a model switch in one transcript.
- Stream end-to-end against a local server: fence → `toolcall_*` events → `stopReason: "toolUse"` →
  `tool_execution_start` → second request body asserted (no `tools`, contains `<tool_result>`); loop
  continues; `length` variant fails the batch with the truncation message; abort mid-call.
- Catalog: `buildOpenRouterCatalog` keeps a tool-less model with `toolCalling: "text"` and leaves
  native models' compat unset (this is what unbreaks
  `cognitivecomputations/dolphin-mistral-24b-venice-edition`).
- coding-agent: system prompt for each mode contains/omits the protocol and the tool names;
  prompt is rebuilt when the model changes.
- Regressions: existing OpenRouter/native tests must pass untouched.

## 10. Acceptance

Run, all green, and re-run generators with a clean diff:

```
pnpm -C packages/ai test
pnpm -C packages/coding-agent test
pnpm generate:models && jj diff --git
pnpm -C packages/coding-agent run generate:references && jj diff --git
pnpm run check
```

Manual smoke with a real endpoint (needs a key, not in CI): add
`cognitivecomputations/dolphin-mistral-24b-venice-edition` to a scratch agent dir's `models.json`,
confirm it appears in `/model`, that a read/bash round trip works, that the second request carries no
`tools`, and that the TUI shows normal tool rows. Expect poor reliability from a 24B Mistral
finetune — the acceptance is "it runs and recovers from its own bad calls", not "it is good".

## 11. Risks / open questions

- Prompt-embedded schemas cost input tokens on every request; measure on a large tool set (bash +
  edit + read + write is small, MCP-heavy sessions are not). Consider truncating long `description`
  fields to a configurable budget.
- Weak models may emit fences constantly, or never. `toolCalling: "none"` is the escape hatch.
- Once tool-less models appear in `/model`, users may pick them by accident and see degraded results.
  The picker marker (7) mitigates; hiding them by default is an alternative if the noise is bad.
- Should phase 1 cover `anthropic-messages` (e.g. a tool-less `~anthropic/*` alias)? The protocol
  module and parser must stay API-agnostic so `anthropic-messages` and `mistral-conversations` can
  adopt it with only request-shape changes.
- Naming (`toolCalling` vs `supportsTools`/`textTools`) and the protocol's exact wording are open;
  behavior in sections 5–7 is not.
