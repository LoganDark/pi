/**
 * Text tool calling: the prompt protocol, parser, replay rendering, and streaming parser for models that cannot call tools
 * natively. A text-mode model is told to end its answer with fenced `tool_call` blocks, and the tool results are sent back
 * as `<tool_result>` user text.
 */

import type { Api, JsonObject, Model, Tool, ToolCall, ToolResultMessage } from "../types.ts";
import { parseJsonWithRepair, parseToolCallArguments } from "./json-parse.ts";

export type ToolCalling = "native" | "text" | "none";

/** The tool-calling mode of a model; models without the compat field use native tools. */
export function getToolCalling(model: Pick<Model<Api>, "compat"> | undefined): ToolCalling {
	// The compat field is per API, and only some APIs declare toolCalling today.
	const compat = model?.compat as { toolCalling?: ToolCalling } | undefined;
	return compat?.toolCalling ?? "native";
}

const MAX_FENCE_BYTES = 64 * 1024;
const FENCE = "```";
const CALL_FENCE_TAG = "tool_call";
const JSON_FENCE_TAG = "json";

/** What a streamed piece of text produced: text to show, or one completed emulated tool call. */
export type TextToolCallStreamAction =
	| { type: "text"; text: string }
	| { type: "toolCall"; toolCall: ToolCall; argumentsText: string };

export interface TextToolCallParseResult {
	/** Text outside call blocks, in order. */
	text: string;
	calls: ToolCall[];
}

/** The instructions that teach a text-mode model the protocol and list its available tools. */
export function renderTextToolInstructions(tools: readonly Tool[]): string {
	const catalogue =
		tools.length > 0
			? tools
					.map(
						(tool) =>
							`- ${tool.name}: ${oneLine(tool.description)}\n  arguments JSON Schema: ${JSON.stringify(tool.parameters)}`,
					)
					.join("\n")
			: "- (no tools are available)";
	const hasBash = tools.some((tool) => tool.name === "bash");
	return [
		"<tool_calling>",
		"This model has no native tool calling. To call a tool, end your answer with one fenced block per call.",
		"",
		"The fence tag is always exactly `tool_call`, not a programming language and not the tool name:",
		"",
		`${FENCE}${CALL_FENCE_TAG}`,
		'{"name": "read", "arguments": {"path": "src/index.ts"}}',
		FENCE,
		"",
		"The body is always one JSON object with exactly two properties:",
		'- "name": the tool name, copied exactly from the available tools.',
		'- "arguments": a JSON object matching that tool\'s arguments schema.',
		"",
		...(hasBash
			? [
					"To run a shell command, call the bash tool; do not write a bash code block:",
					"",
					`${FENCE}${CALL_FENCE_TAG}`,
					'{"name": "bash", "arguments": {"command": "ls -la"}}',
					FENCE,
					"",
				]
			: []),
		"- Do not tag the fence with `bash`, `sh`, or another language name. A code block tagged with a language is not a tool call and no tool runs.",
		'- Emit a block only when you need the tool, then stop and wait: the result comes back as <tool_result name="read">…</tool_result>, with error="true" when it failed.',
		"- Several blocks in one answer are executed in order.",
		"- Never invent tools. If the tools cannot do what is needed, say so instead.",
		"",
		"Available tools:",
		catalogue,
		"</tool_calling>",
	].join("\n");
}

/** Render one tool call for a text-mode model: the model's exact text when known, otherwise the canonical fence. */
export function renderTextToolCall(call: ToolCall): string {
	if (call.rawText !== undefined) return call.rawText;
	const body = JSON.stringify({ name: call.name, arguments: call.arguments });
	return `${FENCE}${CALL_FENCE_TAG}\n${body}\n${FENCE}`;
}

/** Render one tool result as the user text a text-mode model receives. */
export function renderTextToolResult(result: ToolResultMessage): string {
	const text = result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	const hasImages = result.content.some((block) => block.type === "image");
	const body = text.trim().length > 0 ? text : hasImages ? "(see attached image)" : "(no tool output)";
	return `<tool_result name="${escapeAttribute(result.toolName)}" error="${result.isError ? "true" : "false"}">${body}</tool_result>`;
}

/**
 * Parse emulated tool calls out of one complete assistant message. Recognizes `tool_call` fences,
 * `json` fences that hold exactly one call object, and a whole message that is nothing but bare call JSON.
 */
export function parseTextToolCalls(text: string): TextToolCallParseResult {
	const calls: ToolCall[] = [];
	let remaining = "";
	let cursor = 0;
	let foundFenceCall = false;

	while (cursor < text.length) {
		const fence = findFence(text, cursor, true);
		if (fence === undefined || fence.kind === "incomplete") {
			remaining += text.slice(cursor);
			cursor = text.length;
			break;
		}
		if (fence.start > cursor) remaining += text.slice(cursor, fence.start);
		const block = text.slice(fence.start, fence.end);
		const call = parseFenceCall(fence.tag, fence.body, block, calls.length);
		if (call) {
			calls.push(call);
			foundFenceCall = true;
		} else {
			remaining += block;
		}
		cursor = fence.end;
	}

	if (!foundFenceCall) {
		const bare = parseBareCalls(text, calls.length);
		if (bare) return { text: "", calls: bare };
	}
	return { text: remaining, calls };
}

/**
 * Incremental parser for a streamed text-mode response. Text that cannot belong to a call is returned immediately; fenced
 * blocks are held until their closing fence. Emulated calls are returned once their block is complete.
 */
export class TextToolCallStreamParser {
	#pending = "";
	#sequence = 0;
	#bare: "undecided" | "no" | "candidate" = "undecided";

	/** Read the next text delta and return what it completed. */
	append(delta: string): TextToolCallStreamAction[] {
		this.#pending += delta;
		return this.#process(false);
	}

	/** Finish the stream, flushing held text and parsing a final bare-JSON call or unclosed fence as text. */
	finish(): TextToolCallStreamAction[] {
		return this.#process(true);
	}

	#process(endOfStream: boolean): TextToolCallStreamAction[] {
		const actions: TextToolCallStreamAction[] = [];
		if (this.#bare === "undecided") {
			const first = firstNonWhitespace(this.#pending);
			if (first === undefined) {
				if (endOfStream && this.#pending.length > 0) {
					this.#emitText(actions, this.#pending);
					this.#pending = "";
				}
				return actions;
			}
			this.#bare = first === "{" || first === "[" ? "candidate" : "no";
		}

		if (this.#bare === "candidate") {
			if (!endOfStream && this.#pending.length <= MAX_FENCE_BYTES) return actions;
			const parsed = parseTextToolCalls(this.#pending);
			this.#pending = "";
			this.#bare = "no";
			if (parsed.calls.length > 0) {
				if (parsed.text.length > 0) this.#emitText(actions, parsed.text);
				for (const call of parsed.calls) actions.push(this.#callAction(call));
			} else if (parsed.text.length > 0) {
				this.#emitText(actions, parsed.text);
			}
			return actions;
		}

		while (this.#pending.length > 0) {
			const fence = findFence(this.#pending, 0, endOfStream);
			if (fence === undefined) {
				const safeLength = endOfStream
					? this.#pending.length
					: this.#pending.length - trailingBackticks(this.#pending);
				if (safeLength > 0) {
					this.#emitText(actions, this.#pending.slice(0, safeLength));
					this.#pending = this.#pending.slice(safeLength);
				}
				break;
			}
			if (fence.kind === "incomplete") {
				if (fence.start > 0) {
					this.#emitText(actions, this.#pending.slice(0, fence.start));
					this.#pending = this.#pending.slice(fence.start);
					continue;
				}
				if (this.#pending.length > MAX_FENCE_BYTES || endOfStream) {
					this.#emitText(actions, this.#pending);
					this.#pending = "";
				}
				break;
			}
			if (fence.start > 0) {
				this.#emitText(actions, this.#pending.slice(0, fence.start));
				this.#pending = this.#pending.slice(fence.start);
				continue;
			}
			const block = this.#pending.slice(0, fence.end);
			const call = parseFenceCall(fence.tag, fence.body, block, this.#sequence);
			if (call) {
				actions.push(this.#callAction(call));
			} else {
				this.#emitText(actions, block);
			}
			this.#pending = this.#pending.slice(fence.end);
		}
		return actions;
	}

	#emitText(actions: TextToolCallStreamAction[], text: string): void {
		if (text.length > 0) actions.push({ type: "text", text });
	}

	#callAction(call: ToolCall): TextToolCallStreamAction {
		this.#sequence++;
		return { type: "toolCall", toolCall: call, argumentsText: JSON.stringify(call.arguments) };
	}
}

type FenceFinding =
	| { kind: "complete"; start: number; end: number; tag: string; body: string }
	| { kind: "incomplete"; start: number };

/** Find the next Markdown fence in `text`; an opener without a closing fence is reported as incomplete. */
function findFence(text: string, from: number, endOfStream: boolean): FenceFinding | undefined {
	const start = text.indexOf(FENCE, from);
	if (start === -1) return undefined;
	let fenceEnd = start;
	while (text[fenceEnd] === "`") fenceEnd++;
	const newline = text.indexOf("\n", fenceEnd);
	if (newline === -1) return { kind: "incomplete", start };
	const tag = text.slice(fenceEnd, newline).replace(/\r$/, "").trim().toLowerCase();
	const bodyStart = newline + 1;
	const close = findClosingFence(text, bodyStart, endOfStream);
	if (close === undefined) return { kind: "incomplete", start };
	return { kind: "complete", start, end: close.end, tag, body: text.slice(bodyStart, close.start) };
}

function findClosingFence(
	text: string,
	from: number,
	endOfStream: boolean,
): { start: number; end: number } | undefined {
	let lineStart = from;
	while (lineStart <= text.length) {
		const newline = text.indexOf("\n", lineStart);
		const lineEnd = newline === -1 ? text.length : newline;
		let index = lineStart;
		while (index < lineEnd && (text[index] === " " || text[index] === "\t")) index++;
		let count = 0;
		while (index < lineEnd && text[index] === "`") {
			index++;
			count++;
		}
		if (count >= 3) {
			while (index < lineEnd && (text[index] === " " || text[index] === "\t" || text[index] === "\r")) index++;
			if (index === lineEnd) {
				// A closing fence at the very end can still be continued by the next delta.
				if (newline === -1 && !endOfStream) return undefined;
				return { start: lineStart, end: newline === -1 ? lineEnd : newline + 1 };
			}
		}
		if (newline === -1) return undefined;
		lineStart = newline + 1;
	}
	return undefined;
}

function parseFenceCall(tag: string, body: string, rawText: string, sequence: number): ToolCall | undefined {
	const trimmed = body.trim();
	if (trimmed.length === 0) return undefined;
	let value: unknown;
	try {
		value = parseJsonWithRepair<unknown>(trimmed);
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	const name = value.name;
	if (typeof name !== "string" || name.length === 0) return undefined;
	const argumentsValue = value.arguments;
	if (tag === JSON_FENCE_TAG) {
		if (!isRecord(argumentsValue)) return undefined;
		return makeCall(name, argumentsValue, rawText, sequence);
	}
	if (tag === CALL_FENCE_TAG) {
		return makeCall(name, argumentsValue, rawText, sequence);
	}
	return undefined;
}

function parseBareCalls(text: string, sequence: number): ToolCall[] | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
	let value: unknown;
	try {
		value = parseJsonWithRepair<unknown>(trimmed);
	} catch {
		return undefined;
	}
	const entries = bareCallEntries(value);
	if (!entries) return undefined;
	const calls: ToolCall[] = [];
	for (const entry of entries) {
		const call = makeCall(
			entry.name,
			entry.arguments,
			entries.length === 1 ? trimmed : undefined,
			sequence + calls.length,
		);
		if (!call) return undefined;
		calls.push(call);
	}
	return calls.length > 0 ? calls : undefined;
}

function bareCallEntries(value: unknown): Array<{ name: string; arguments: unknown }> | undefined {
	if (Array.isArray(value)) return value.flatMap((entry) => bareCallEntries(entry) ?? []);
	if (!isRecord(value)) return undefined;
	if (Array.isArray(value.tool_calls)) {
		return value.tool_calls.flatMap((entry) => bareCallEntries(entry) ?? []);
	}
	return typeof value.name === "string" ? [{ name: value.name, arguments: value.arguments }] : undefined;
}

function makeCall(name: string, argumentsValue: unknown, rawText: string | undefined, sequence: number): ToolCall {
	const call: ToolCall = {
		type: "toolCall",
		id: `textcall_${sequence}`,
		name,
		arguments: {},
		...(rawText === undefined ? {} : { rawText }),
	};
	if (isRecord(argumentsValue)) {
		// JSON text from the model: a parsed object is the arguments (trust boundary).
		call.arguments = argumentsValue as JsonObject;
	} else if (typeof argumentsValue === "string") {
		Object.assign(call, parseToolCallArguments(argumentsValue));
	} else if (argumentsValue !== undefined) {
		Object.assign(call, parseToolCallArguments(JSON.stringify(argumentsValue)));
	}
	return call;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstNonWhitespace(text: string): string | undefined {
	for (const char of text) if (!/\s/.test(char)) return char;
	return undefined;
}

function trailingBackticks(text: string): number {
	let count = 0;
	for (let index = text.length - 1; index >= 0 && text[index] === "`"; index--) count++;
	return Math.min(count, 2);
}

function oneLine(text: string): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > 500 ? `${collapsed.slice(0, 497)}...` : collapsed;
}

function escapeAttribute(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}
