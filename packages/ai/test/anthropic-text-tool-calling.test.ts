import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { buildOpenRouterCatalog } from "../catalog/sources/openrouter.ts";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import type { Context, Model, Tool, ToolResultMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const readTool: Tool = {
	name: "read",
	description: "Read a file.",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function createModel(compat?: Model<"anthropic-messages">["compat"]): Model<"anthropic-messages"> {
	return {
		id: "claude-text-tools",
		name: "Claude text tools",
		api: "anthropic-messages",
		provider: "test-anthropic",
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
		compat,
	};
}

function createSseResponse(events: Array<{ event: string; data: unknown }>): Response {
	const body = events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n`).join("\n");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function createFakeClient(
	bodies: Array<Record<string, unknown>>,
	responseFor: (body: Record<string, unknown>) => Response,
): Anthropic {
	return {
		beta: {
			messages: {
				create: (body: Record<string, unknown>) => {
					bodies.push(body);
					const response = responseFor(body);
					return { asResponse: async () => response };
				},
			},
		},
	} as unknown as Anthropic;
}

function messageStart(id: string): { event: string; data: unknown } {
	return {
		event: "message_start",
		data: {
			type: "message_start",
			message: {
				id,
				model: "claude-text-tools",
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0 },
			},
		},
	};
}

function textResponse(...deltas: string[]): Response {
	return createSseResponse([
		messageStart("msg_text_tools"),
		{
			event: "content_block_start",
			data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		},
		...deltas.map((text) => ({
			event: "content_block_delta",
			data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		})),
		{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
		{
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
			},
		},
		{ event: "message_stop", data: { type: "message_stop" } },
	]);
}

function toolCallResponse(): Response {
	return textResponse(
		"I'll read it.\n\n```tool_call\n",
		'{"name": "read", "arguments": {"path": "README.md"}}\n```\n',
	);
}

function buildContext(): Context {
	return {
		systemPrompt: "System",
		tools: [readTool],
		messages: [{ role: "user", content: "read README.md", timestamp: 1 }],
	};
}

describe("anthropic-messages text tool calling", () => {
	it("sends no tool fields, parses a fenced call, and replays results as tool_result text", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		const model = createModel({ toolCalling: "text", supportsEagerToolInputStreaming: false });
		const client = createFakeClient(bodies, (_body) =>
			bodies.length === 1 ? toolCallResponse() : textResponse("Done."),
		);

		const first = await streamAnthropic(model, normalizeContext(buildContext()), {
			client,
			toolChoice: "auto",
			cacheRetention: "none",
		}).result();

		expect(first.stopReason).toBe("toolUse");
		const toolCall = first.content.find((block) => block.type === "toolCall");
		expect(toolCall).toMatchObject({
			type: "toolCall",
			name: "read",
			arguments: { path: "README.md" },
		});
		expect(
			first.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join(""),
		).toBe("I'll read it.\n\n");

		const firstBody = bodies[0]!;
		expect(firstBody.tools).toBeUndefined();
		expect(firstBody.tool_choice).toBeUndefined();
		expect(firstBody.betas).toBeUndefined();

		if (toolCall?.type !== "toolCall") throw new Error("missing tool call");
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: [{ type: "text", text: "README contents" }],
			isError: false,
			timestamp: 3,
		};
		const second = await streamAnthropic(
			model,
			normalizeContext({
				...buildContext(),
				messages: [...buildContext().messages, first, toolResult],
			}),
			{ client, cacheRetention: "none" },
		).result();
		expect(second.stopReason).toBe("stop");

		const secondBody = bodies[1]!;
		expect(secondBody.tools).toBeUndefined();
		expect(secondBody.tool_choice).toBeUndefined();

		const messages = secondBody.messages as Array<{ role: string; content: unknown }>;
		const assistant = messages.find((message) => message.role === "assistant");
		const assistantText = (assistant?.content as Array<{ type: string; text: string }>)
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		expect(assistantText).toContain("```tool_call");
		expect(assistantText).toContain('"path": "README.md"');
		expect(assistant?.content as Array<{ type: string }>).not.toContainEqual(
			expect.objectContaining({ type: "tool_use" }),
		);

		const userResult = messages.find(
			(message) =>
				Array.isArray(message.content) &&
				(message.content as Array<{ type?: string; text?: string }>).some((block) =>
					block.text?.includes("<tool_result"),
				),
		);
		const userResultText = (userResult?.content as Array<{ type: string; text: string }>)
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		expect(userResultText).toContain('<tool_result name="read" error="false">README contents</tool_result>');
		for (const message of messages) {
			if (!Array.isArray(message.content)) continue;
			expect(message.content as Array<{ type: string }>).not.toContainEqual(
				expect.objectContaining({ type: "tool_result" }),
			);
		}
	});

	it("keeps a truncated call as length", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		const response = createSseResponse([
			messageStart("msg_text_tools_length"),
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			},
			{
				event: "content_block_delta",
				data: {
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: '```tool_call\n{"name": "read", "arguments": {"path": "a"}}\n```' },
				},
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
			{
				event: "message_delta",
				data: {
					type: "message_delta",
					delta: { stop_reason: "max_tokens" },
					usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
				},
			},
			{ event: "message_stop", data: { type: "message_stop" } },
		]);
		const result = await streamAnthropic(createModel({ toolCalling: "text" }), normalizeContext(buildContext()), {
			client: createFakeClient(bodies, () => response),
			cacheRetention: "none",
		}).result();

		expect(result.stopReason).toBe("length");
		expect(result.content.some((block) => block.type === "toolCall")).toBe(true);
	});

	it("includes tool-less anthropic Messages models in the OpenRouter catalog", () => {
		const catalog = buildOpenRouterCatalog(
			[
				{
					id: "anthropic/claude-text-only",
					name: "Claude text only",
					supported_parameters: [],
					pricing: { prompt: "0.000001", completion: "0.000005" },
				},
			],
			[],
			[],
		);

		expect(catalog.chat[0]).toMatchObject({
			id: "anthropic/claude-text-only",
			api: "anthropic-messages",
			compat: { toolCalling: "text" },
		});
	});
});
