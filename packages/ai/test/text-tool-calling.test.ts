import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildOpenRouterCatalog } from "../catalog/sources/openrouter.ts";
import { convertMessages, stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	OpenAICompletionsCompat,
	Tool,
	ToolResultMessage,
	Usage,
} from "../src/types.ts";
import {
	parseTextToolCalls,
	renderTextToolInstructions,
	type TextToolCallStreamAction,
	TextToolCallStreamParser,
} from "../src/utils/text-tool-calling.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const emptyUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const readTool: Tool = {
	name: "read",
	description: "Read a file.",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function buildModel(compat?: OpenAICompletionsCompat, baseUrl = "http://127.0.0.1:1"): Model<"openai-completions"> {
	return {
		id: "text-tools-model",
		name: "Text tools model",
		api: "openai-completions",
		provider: "text-tools-test",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
		compat,
	};
}

function streamActions(parser: TextToolCallStreamParser, deltas: readonly string[]): TextToolCallStreamAction[] {
	const actions = deltas.flatMap((delta) => parser.append(delta));
	actions.push(...parser.finish());
	return actions;
}

function actionText(actions: readonly TextToolCallStreamAction[]): string {
	return actions
		.filter((action) => action.type === "text")
		.map((action) => action.text)
		.join("");
}

function actionCalls(actions: readonly TextToolCallStreamAction[]): AssistantMessage["content"] {
	return actions.flatMap((action) => (action.type === "toolCall" ? [action.toolCall] : []));
}

describe("parseTextToolCalls", () => {
	it("parses a canonical tool_call fence and preserves its exact text", () => {
		const callText = '```tool_call\n{"name": "read", "arguments": {"path": "src/index.ts"}}\n```';
		const result = parseTextToolCalls(`Before.\n\n${callText}\n\nAfter.`);

		expect(result.text).toBe("Before.\n\n\nAfter.");
		expect(result.calls).toHaveLength(1);
		expect(result.calls[0]).toEqual({
			type: "toolCall",
			id: "textcall_0",
			name: "read",
			arguments: { path: "src/index.ts" },
			rawText: `${callText}\n`,
		});
	});

	it("accepts a case-insensitive tag with surrounding whitespace", () => {
		const result = parseTextToolCalls('```  Tool_Call  \r\n{"name": "read", "arguments": {"path": "a"}}\r\n```\r\n');

		expect(result.calls).toHaveLength(1);
		expect(result.calls[0]?.name).toBe("read");
		expect(result.calls[0]?.arguments).toEqual({ path: "a" });
		expect(result.text).toBe("");
	});

	it("parses a json fence only when it is one call object", () => {
		const call = parseTextToolCalls('```json\n{"name": "read", "arguments": {"path": "a"}}\n```');
		expect(call.calls).toHaveLength(1);

		const notCall = parseTextToolCalls('```json\n{"path": "a"}\n```');
		expect(notCall.calls).toHaveLength(0);
		expect(notCall.text).toContain("```json");

		const notObjectArguments = parseTextToolCalls('```json\n{"name": "read", "arguments": ["a"]}\n```');
		expect(notObjectArguments.calls).toHaveLength(0);
	});

	it("parses a whole message that is bare call JSON", () => {
		const object = parseTextToolCalls('  {"name": "read", "arguments": {"path": "a"}}  ');
		expect(object.text).toBe("");
		expect(object.calls).toHaveLength(1);

		const array = parseTextToolCalls(
			'[{"name": "read", "arguments": {"path": "a"}}, {"name": "bash", "arguments": {"command": "ls"}}]',
		);
		expect(array.calls.map((call) => call.name)).toEqual(["read", "bash"]);

		const wrapper = parseTextToolCalls('{"tool_calls": [{"name": "read", "arguments": {"path": "a"}}]}');
		expect(wrapper.calls).toHaveLength(1);
		expect(wrapper.calls[0]?.name).toBe("read");
	});

	it("does not treat JSON inside prose as a call", () => {
		const text = 'The answer is {"name": "read", "arguments": {"path": "a"}}.';
		const result = parseTextToolCalls(text);
		expect(result.calls).toHaveLength(0);
		expect(result.text).toBe(text);
	});

	it("leaves an unclosed fence as text", () => {
		const text = '```tool_call\n{"name": "read", "arguments": {"path": "a"}}';
		const result = parseTextToolCalls(text);
		expect(result.calls).toHaveLength(0);
		expect(result.text).toBe(text);
	});

	it("parses several calls with prose between them", () => {
		const result = parseTextToolCalls(
			'First.\n```tool_call\n{"name": "read", "arguments": {"path": "a"}}\n```\nMiddle.\n```tool_call\n{"name": "bash", "arguments": {"command": "ls"}}\n```\nLast.',
		);
		expect(result.calls.map((call) => call.name)).toEqual(["read", "bash"]);
		expect(result.text).toBe("First.\nMiddle.\nLast.");
	});

	it("reports malformed arguments and keeps the call", () => {
		const result = parseTextToolCalls('```tool_call\n{"name": "read", "arguments": "{not json"}\n```');
		expect(result.calls).toHaveLength(1);
		expect(result.calls[0]?.arguments).toEqual({});
		expect(result.calls[0]?.argumentsError).toContain("Received arguments:");
		expect(result.calls[0]?.argumentsError).toContain("{not json");
	});

	it("keeps an unknown tool name so the agent loop can report it", () => {
		const result = parseTextToolCalls('```tool_call\n{"name": "made_up", "arguments": {}}\n```');
		expect(result.calls[0]?.name).toBe("made_up");
	});

	it("handles a closing fence at the end of the message", () => {
		const result = parseTextToolCalls('```tool_call\n{"name": "read", "arguments": {}}\n```');
		expect(result.calls).toHaveLength(1);
		expect(result.text).toBe("");
	});
});

describe("TextToolCallStreamParser", () => {
	it("emits prose immediately and the call when its fence closes", () => {
		const parser = new TextToolCallStreamParser();
		const first = parser.append("Let me read it.\n\n```tool_");
		expect(actionText(first)).toBe("Let me read it.\n\n");

		const second = parser.append('call\n{"name": "read", "arguments": {"path": "a"}}\n``');
		expect(actionText(second)).toBe("");
		expect(actionCalls(second)).toHaveLength(0);

		const final = parser.append("`\n");
		expect(actionText(final)).toBe("");
		expect(actionCalls(final)).toHaveLength(1);
		expect(parser.finish()).toEqual([]);
	});

	it("emits a completed call without duplicating it as text", () => {
		const actions = streamActions(new TextToolCallStreamParser(), [
			"```tool_call\n",
			'{"name": "read", "arguments": {"path": "a"}}\n',
			"```\n",
		]);
		expect(actionText(actions)).toBe("");
		expect(actionCalls(actions)).toHaveLength(1);
	});

	it("flushes a non-call fence as text", () => {
		const actions = streamActions(new TextToolCallStreamParser(), ["```python\n", "print(1)\n", "```"]);
		expect(actionText(actions)).toBe("```python\nprint(1)\n```");
		expect(actionCalls(actions)).toHaveLength(0);
	});

	it("flushes an unclosed fence as text at the end", () => {
		const actions = streamActions(new TextToolCallStreamParser(), [
			"```tool_call\n",
			'{"name": "read", "arguments": {}}',
		]);
		expect(actionText(actions)).toBe('```tool_call\n{"name": "read", "arguments": {}}');
		expect(actionCalls(actions)).toHaveLength(0);
	});

	it("parses a whole-message bare JSON call at the end", () => {
		const actions = streamActions(new TextToolCallStreamParser(), [
			'{"name": "read", ',
			'"arguments": {"path": "a"}}',
		]);
		expect(actionText(actions)).toBe("");
		expect(actionCalls(actions)).toHaveLength(1);
	});

	it("flushes text beyond the buffer cap", () => {
		const parser = new TextToolCallStreamParser();
		const oversized = `\`\`\`tool_call\n${"x".repeat(70 * 1024)}`;
		const actions = [...parser.append(oversized), ...parser.finish()];
		expect(actionText(actions)).toBe(oversized);
		expect(actionCalls(actions)).toHaveLength(0);
	});
});

describe("text tool calling prompt", () => {
	it("lists the protocol and each declared tool", () => {
		const text = renderTextToolInstructions([readTool]);
		expect(text).toContain("<tool_calling>");
		expect(text).toContain("```tool_call");
		expect(text).toContain("- read: Read a file.");
		expect(text).toContain('"path":{"type":"string"}');
	});

	it("explains the exact fence tag and rejects language-tagged blocks", () => {
		const text = renderTextToolInstructions([readTool]);
		expect(text).toContain("The fence tag is always exactly `tool_call`");
		expect(text).toContain("The body is always one JSON object");
		expect(text).toContain('"name": the tool name');
		expect(text).toContain('"arguments": a JSON object');
		expect(text).toContain("Do not tag the fence with `bash`, `sh`, or another language name");
	});

	it("shows a bash command as the bash tool's command argument", () => {
		const text = renderTextToolInstructions([
			readTool,
			{
				name: "bash",
				description: "Run a shell command.",
				parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
			},
		]);
		expect(text).toContain("do not write a bash code block");
		expect(text).toContain('{"name": "bash", "arguments": {"command": "ls -la"}}');
	});

	it("omits the bash example when bash is not declared", () => {
		const text = renderTextToolInstructions([readTool]);
		expect(text).not.toContain('{"name": "bash"');
	});
});

describe("OpenRouter catalog", () => {
	it("keeps a tool-less model with text tool calling and leaves native models unset", () => {
		const catalog = buildOpenRouterCatalog(
			[
				{
					id: "cognitivecomputations/dolphin-mistral-24b-venice-edition",
					name: "Dolphin Mistral",
					supported_parameters: [],
					pricing: { prompt: "0.0000002", completion: "0.0000009" },
				},
				{
					id: "openai/gpt-5",
					name: "GPT-5",
					supported_parameters: ["tools"],
					pricing: { prompt: "0.000001", completion: "0.000005" },
				},
			],
			[],
			[],
		);

		expect(catalog.chat[0]?.id).toBe("cognitivecomputations/dolphin-mistral-24b-venice-edition");
		expect(catalog.chat[0]?.compat).toEqual({ toolCalling: "text" });
		expect(catalog.chat[1]?.compat).toBeUndefined();
	});
});

interface ChatCompletionsRequestBody {
	model: string;
	messages: Array<{ role: string; content?: unknown }>;
	tools?: unknown;
	tool_choice?: unknown;
	parallel_tool_calls?: unknown;
	functions?: unknown;
	function_call?: unknown;
}

function sseChunk(delta: { content?: string }, finishReason: string | null = null): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-text-tools",
		object: "chat.completion.chunk",
		created: 0,
		model: "text-tools-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(finishReason ? { usage: { prompt_tokens: 1, completion_tokens: 1 } } : {}),
	})}\n\n`;
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function buildUserContext(text = "read README.md"): Context {
	return { messages: [{ role: "user", content: text, timestamp: 1 }] };
}

describe("openai-completions text tool calling", () => {
	afterEach(() => {
		delete process.env.OPENAI_API_KEY;
	});

	it("sends no tool fields, parses a fenced call, and replays results as tool_result text", async () => {
		const requestBodies: ChatCompletionsRequestBody[] = [];
		const server = http.createServer(async (req, res) => {
			if (req.method !== "POST" || req.url !== "/chat/completions") {
				res.writeHead(404).end();
				return;
			}
			let rawBody = "";
			for await (const chunk of req) rawBody += chunk.toString();
			requestBodies.push(JSON.parse(rawBody) as ChatCompletionsRequestBody);
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			if (requestBodies.length === 1) {
				res.write(sseChunk({ content: "I'll read it.\n\n```tool_call\n" }));
				res.write(sseChunk({ content: '{"name": "read", "arguments": {"path": "README.md"}}\n```\n' }));
				res.write(sseChunk({}, "stop"));
			} else {
				res.write(sseChunk({ content: "Done." }));
				res.write(sseChunk({}, "stop"));
			}
			res.write("data: [DONE]\n\n");
			res.end();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");

		try {
			const { port } = server.address() as AddressInfo;
			const model = buildModel({ toolCalling: "text" }, `http://127.0.0.1:${port}`);
			const firstEvents = await collectEvents(
				streamOpenAICompletions(model, normalizeContext({ ...buildUserContext(), tools: [readTool] }), {
					apiKey: "test-key",
					toolChoice: "auto",
				}),
			);
			const done = firstEvents.find((event) => event.type === "done");
			expect(done?.type).toBe("done");
			if (done?.type !== "done") throw new Error("missing done event");
			expect(done.reason).toBe("toolUse");
			const assistant = done.message;
			const toolCall = assistant.content.find((block) => block.type === "toolCall");
			expect(toolCall).toMatchObject({
				type: "toolCall",
				name: "read",
				arguments: { path: "README.md" },
			});
			expect(
				assistant.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join(""),
			).toBe("I'll read it.\n\n");
			expect(firstEvents.filter((event) => event.type === "toolcall_start")).toHaveLength(1);
			expect(firstEvents.filter((event) => event.type === "toolcall_end")).toHaveLength(1);

			const firstBody = requestBodies[0]!;
			expect(firstBody.tools).toBeUndefined();
			expect(firstBody.tool_choice).toBeUndefined();
			expect(firstBody.parallel_tool_calls).toBeUndefined();
			expect(firstBody.functions).toBeUndefined();
			expect(firstBody.function_call).toBeUndefined();

			if (toolCall?.type !== "toolCall") throw new Error("missing tool call");
			const toolResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				content: [{ type: "text", text: "README contents" }],
				isError: false,
				timestamp: 3,
			};
			const replayContext: Context = {
				messages: [...buildUserContext().messages, assistant, toolResult],
				tools: [readTool],
			};
			const secondEvents = await collectEvents(
				streamOpenAICompletions(model, normalizeContext(replayContext), { apiKey: "test-key" }),
			);
			expect(secondEvents.some((event) => event.type === "done")).toBe(true);
			const secondBody = requestBodies[1]!;
			expect(secondBody.tools).toBeUndefined();
			const assistantReplay = secondBody.messages.find((message) => message.role === "assistant");
			expect(assistantReplay?.content).toContain("```tool_call");
			expect(assistantReplay?.content).toContain('"path": "README.md"');
			const userReplay = secondBody.messages.find(
				(message) => typeof message.content === "string" && message.content.startsWith("<tool_result"),
			);
			expect(userReplay?.content).toBe('<tool_result name="read" error="false">README contents</tool_result>');
			expect(secondBody.messages.some((message) => message.role === "tool")).toBe(false);
		} finally {
			server.close();
		}
	});

	it("keeps a truncated call as length so the agent loop can fail the batch", async () => {
		const server = http.createServer(async (req, res) => {
			for await (const _chunk of req) {
				// Drain the request body.
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(sseChunk({ content: '```tool_call\n{"name": "read", "arguments": {"path": "a"}}\n```' }));
			res.write(sseChunk({}, "length"));
			res.write("data: [DONE]\n\n");
			res.end();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const { port } = server.address() as AddressInfo;
			const events = await collectEvents(
				streamOpenAICompletions(
					buildModel({ toolCalling: "text" }, `http://127.0.0.1:${port}`),
					normalizeContext({ ...buildUserContext(), tools: [readTool] }),
					{ apiKey: "test-key" },
				),
			);
			const done = events.find((event) => event.type === "done");
			expect(done?.type === "done" ? done.reason : undefined).toBe("length");
			if (done?.type === "done") {
				expect(done.message.content.some((block) => block.type === "toolCall")).toBe(true);
			}
		} finally {
			server.close();
		}
	});

	it("omits tools in text mode even with requiresToolsWithToolHistory and native history", () => {
		const messages = convertMessages(
			buildModel({ toolCalling: "text", requiresToolsWithToolHistory: true }),
			normalizeContext({
				systemPrompt: "System",
				tools: [readTool],
				messages: [
					{
						role: "assistant",
						content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } }],
						api: "openai-completions",
						provider: "text-tools-test",
						model: "text-tools-model",
						usage: emptyUsage,
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "call_1",
						toolName: "read",
						content: [{ type: "text", text: "contents" }],
						isError: false,
						timestamp: 3,
					},
				],
			}),
			{
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsReasoningEffort: true,
				supportsUsageInStreaming: true,
				supportsFinishReason: true,
				maxTokensField: "max_tokens",
				requiresToolResultName: false,
				requiresAssistantAfterToolResult: true,
				requiresNonNullAssistantContent: false,
				requiresToolsWithToolHistory: true,
				toolCalling: "text",
				requiresThinkingAsText: false,
				requiresReasoningContentOnAssistantMessages: false,
				thinkingFormat: "openai",
				openRouterRouting: {},
				vercelGatewayRouting: {},
				chatTemplateKwargs: {},
				chatTemplateArgs: {},
				zaiToolStream: false,
				supportsThinkingTokenBudget: false,
				thinkingTokenBudgetField: undefined,
				supportsStrictMode: false,
				supportsOpenAIGrammarTools: false,
				supportsMidConvoSystemMessages: false,
				supportsMidConvoToolAdditions: false,
				cacheControlFormat: undefined,
				sendSessionAffinityHeaders: false,
				sessionAffinityFormat: "openai",
				supportsLongCacheRetention: true,
			},
		);

		expect(messages.some((message) => message.role === "tool")).toBe(false);
		expect(messages.find((message) => message.role === "assistant" && "content" in message)?.content).toContain(
			"```tool_call",
		);
		expect(messages.find((message) => message.role === "user" && message.content !== "System")?.content).toContain(
			"<tool_result",
		);
	});
});
