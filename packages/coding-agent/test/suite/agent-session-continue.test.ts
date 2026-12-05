import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, getMessageText, getUserTexts } from "./harness.ts";

describe("AgentSession continue", () => {
	it("continues the last response without adding a user message", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		try {
			harness.setResponses([
				fauxAssistantMessage("Recursion is a function", { stopReason: "error", errorMessage: "429 rate limited" }),
			]);
			await harness.session.prompt("Explain recursion");

			let requestRoles: string[] = [];
			let requestTexts: string[] = [];
			harness.setResponses([
				(context) => {
					requestRoles = context.messages.map((message) => message.role);
					requestTexts = context.messages.map((message) => getMessageText(message));
					return fauxAssistantMessage(" that calls itself.");
				},
			]);
			await harness.session.continueLastResponse();

			expect(requestRoles.slice(-2)).toEqual(["user", "assistant"]);
			expect(requestTexts.slice(-2)).toEqual(["Explain recursion", "Recursion is a function"]);
			expect(getUserTexts(harness)).toEqual(["Explain recursion"]);
			expect(getAssistantTexts(harness)).toEqual(["Recursion is a function", " that calls itself."]);
		} finally {
			harness.cleanup();
		}
	});

	it("continues a response that ended early on its own", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		try {
			harness.setResponses([fauxAssistantMessage("Let me check the file")]);
			await harness.session.prompt("Fix the bug");

			let requestRoles: string[] = [];
			harness.setResponses([
				(context) => {
					requestRoles = context.messages.map((message) => message.role);
					return fauxAssistantMessage(" and then run the tests.");
				},
			]);
			await harness.session.continueLastResponse();

			expect(requestRoles.slice(-2)).toEqual(["user", "assistant"]);
			expect(getUserTexts(harness)).toEqual(["Fix the bug"]);
			expect(getAssistantTexts(harness)).toEqual(["Let me check the file", " and then run the tests."]);
		} finally {
			harness.cleanup();
		}
	});

	it("responds again from the last user message when the response has no text", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		try {
			harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limited" })]);
			await harness.session.prompt("Explain recursion");

			harness.setResponses([fauxAssistantMessage("Recursion is a function that calls itself.")]);
			await harness.session.continueLastResponse();

			expect(getUserTexts(harness)).toEqual(["Explain recursion"]);
			expect(getAssistantTexts(harness)).toEqual(["", "Recursion is a function that calls itself."]);
		} finally {
			harness.cleanup();
		}
	});

	it("continues a response that was aborted", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		try {
			harness.setResponses([fauxAssistantMessage("Recursion is", { stopReason: "aborted" })]);
			await harness.session.prompt("Explain recursion");

			harness.setResponses([fauxAssistantMessage(" a function that calls itself.")]);
			await harness.session.continueLastResponse();

			expect(getUserTexts(harness)).toEqual(["Explain recursion"]);
			expect(getAssistantTexts(harness)).toEqual(["Recursion is", " a function that calls itself."]);
		} finally {
			harness.cleanup();
		}
	});

	it("answers a session that has only a system prompt", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		try {
			let requestRoles: string[] = [];
			harness.setResponses([
				(context) => {
					requestRoles = context.messages.map((message) => message.role);
					return fauxAssistantMessage("Ready.");
				},
			]);

			await harness.session.continueLastResponse();

			expect(requestRoles).toEqual(["system"]);
			expect(getUserTexts(harness)).toEqual([]);
			expect(getAssistantTexts(harness)).toEqual(["Ready."]);
		} finally {
			harness.cleanup();
		}
	});

	it("answers a pending user message without adding another one", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		try {
			harness.sessionManager.appendMessage({
				role: "user",
				content: "Explain recursion",
				timestamp: Date.now(),
			});
			harness.session.refreshContext();

			let requestRoles: string[] = [];
			harness.setResponses([
				(context) => {
					requestRoles = context.messages.map((message) => message.role);
					return fauxAssistantMessage("Recursion is a function that calls itself.");
				},
			]);

			await harness.session.continueLastResponse();

			expect(requestRoles.filter((role) => role === "user")).toHaveLength(1);
			expect(requestRoles).toContain("system");
			expect(getUserTexts(harness)).toEqual(["Explain recursion"]);
			expect(getAssistantTexts(harness)).toEqual(["Recursion is a function that calls itself."]);
		} finally {
			harness.cleanup();
		}
	});

	it("rejects while a response is active", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		try {
			let continueError: unknown;
			harness.setResponses([
				async () => {
					continueError = await harness.session.continueLastResponse().catch((error) => error);
					return fauxAssistantMessage("Recursion is a function that calls itself.");
				},
			]);
			await harness.session.prompt("Explain recursion");

			expect(continueError).toEqual(new Error("Wait for the current response to finish before continuing."));
		} finally {
			harness.cleanup();
		}
	});
});
