import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";

interface AnthropicPayload {
	messages?: Array<{ role: string; content: Array<{ type: string; text?: string; thinking?: string }> }>;
}

const model: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Claude Test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://127.0.0.1:9/anthropic",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 8192,
};

const interrupted: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "start with the base case" },
		{ type: "text", text: "Recursion is a function that calls" },
		{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
	],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "error",
	errorMessage: "429 rate limited",
	timestamp: Date.now(),
};

async function capturePayload(context: Context): Promise<AnthropicPayload> {
	let captured: AnthropicPayload | undefined;
	const stream = streamSimple(model, context, {
		apiKey: "fake-key",
		onPayload: (payload) => {
			captured = payload as AnthropicPayload;
			throw new Error("payload captured");
		},
	});
	await stream.result();
	if (!captured) throw new Error("Expected the payload to be captured before the request");
	return captured;
}

describe("continuation prefill", () => {
	it("sends the text of an interrupted trailing response as the assistant prefill", async () => {
		const payload = await capturePayload({
			messages: [{ role: "user", content: "Explain recursion", timestamp: Date.now() }, interrupted],
		});

		expect(payload.messages?.at(-1)).toEqual({
			role: "assistant",
			content: [{ type: "text", text: "Recursion is a function that calls" }],
		});
	});
});
