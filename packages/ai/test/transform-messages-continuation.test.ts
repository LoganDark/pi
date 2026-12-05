import { describe, expect, it } from "vitest";
import { transformMessages } from "../src/api/transform-messages.ts";
import type { AssistantMessage, Message, Model } from "../src/types.ts";

const model: Model<"openai-completions"> = {
	id: "gpt-test",
	name: "GPT Test",
	api: "openai-completions",
	provider: "test",
	baseUrl: "https://api.example.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 16384,
};

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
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
		stopReason,
		...(stopReason === "error" ? { errorMessage: "429 rate limited" } : {}),
		timestamp: Date.now(),
	};
}

const user = (text: string): Message => ({ role: "user", content: text, timestamp: Date.now() });

describe("interrupted responses", () => {
	it("replays a trailing interrupted response as the continuation prefill", () => {
		const messages: Message[] = [
			user("Explain recursion"),
			assistant(
				[
					{ type: "thinking", thinking: "Start with the base case" },
					{ type: "text", text: "Recursion is a function that calls" },
					{ type: "text", text: " itself. For example:\n\n", textSignature: '{"v":1,"id":"msg_1"}' },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
				],
				"error",
			),
		];

		const result = transformMessages(messages, model);

		expect(result.map((message) => message.role)).toEqual(["user", "assistant"]);
		const replayed = result[1] as AssistantMessage;
		// Only the text carries over: the thinking has no usable signature, the tool call has no
		// result, and the prefill ends at its last non-whitespace character.
		expect(replayed.content).toEqual([
			{ type: "text", text: "Recursion is a function that calls" },
			{ type: "text", text: " itself. For example:" },
		]);
	});

	it("folds an interrupted response into the assistant message that continued it", () => {
		const messages: Message[] = [
			user("Explain recursion"),
			assistant([{ type: "text", text: "Recursion is a function that calls itself." }], "aborted"),
			assistant([
				{ type: "thinking", thinking: "Continue with an example" },
				{ type: "text", text: " A factorial is the usual example." },
			]),
		];

		const result = transformMessages(messages, model);

		expect(result.map((message) => message.role)).toEqual(["user", "assistant"]);
		// The continuation's thinking stays first, where the provider expects it.
		expect((result[1] as AssistantMessage).content).toEqual([
			{ type: "thinking", thinking: "Continue with an example" },
			{ type: "text", text: "Recursion is a function that calls itself." },
			{ type: "text", text: " A factorial is the usual example." },
		]);
	});

	it("joins consecutive interrupted responses", () => {
		const messages: Message[] = [
			user("Explain recursion"),
			assistant([{ type: "text", text: "Recursion is" }], "error"),
			assistant([{ type: "text", text: " a function that calls itself." }], "aborted"),
		];

		const result = transformMessages(messages, model);

		expect(result.map((message) => message.role)).toEqual(["user", "assistant"]);
		expect((result[1] as AssistantMessage).content).toEqual([
			{ type: "text", text: "Recursion is" },
			{ type: "text", text: " a function that calls itself." },
		]);
	});

	it("drops an interrupted response that was abandoned for another turn", () => {
		const messages: Message[] = [
			user("Explain recursion"),
			assistant([{ type: "text", text: "Recursion is a function that" }], "error"),
			user("Never mind, explain loops"),
			assistant([{ type: "text", text: "Loops repeat a block." }]),
		];

		const result = transformMessages(messages, model);

		expect(result.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
	});

	it("drops an interrupted response that has no text", () => {
		const messages: Message[] = [user("Explain recursion"), assistant([], "error")];

		const result = transformMessages(messages, model);

		expect(result.map((message) => message.role)).toEqual(["user"]);
	});
});

describe("trailing prefill", () => {
	it("ends a trailing completed response at its last non-whitespace character", () => {
		const messages: Message[] = [
			user("Explain recursion"),
			assistant([{ type: "text", text: "Recursion is a function that calls itself.\n\n" }]),
		];

		const result = transformMessages(messages, model);

		expect(result.map((message) => message.role)).toEqual(["user", "assistant"]);
		expect((result[1] as AssistantMessage).content).toEqual([
			{ type: "text", text: "Recursion is a function that calls itself." },
		]);
	});

	it("keeps the whitespace of a completed response that does not end the transcript", () => {
		const messages: Message[] = [
			user("Explain recursion"),
			assistant([{ type: "text", text: "Recursion is a function that calls itself.\n\n" }]),
			user("And loops?"),
		];

		const result = transformMessages(messages, model);

		expect((result[1] as AssistantMessage).content).toEqual([
			{ type: "text", text: "Recursion is a function that calls itself.\n\n" },
		]);
	});
});
