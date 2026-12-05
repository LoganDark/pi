import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, getUserTexts } from "./harness.ts";

describe("AgentSession retry", () => {
	it("rewinds to the last user message, removing only what follows it", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first response")]);
			await harness.session.prompt("first");
			harness.setResponses([fauxAssistantMessage("second response")]);
			await harness.session.prompt("second");

			const discardedLeafId = harness.sessionManager.getLeafId();
			const result = await harness.session.rewindLastUserMessage();

			expect(result).toBe("second");
			expect(getUserTexts(harness)).toEqual(["first", "second"]);
			expect(getAssistantTexts(harness)).toEqual(["first response"]);
			expect(harness.session.messages.map((message) => message.role)).toEqual([
				"system",
				"user",
				"assistant",
				"user",
			]);
			expect(harness.sessionManager.getBranch().some((entry) => entry.id === discardedLeafId)).toBe(false);
		} finally {
			harness.cleanup();
		}
	});

	it("responds to the kept user message without adding a new one", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first response")]);
			await harness.session.prompt("first");
			harness.setResponses([fauxAssistantMessage("second response")]);
			await harness.session.prompt("second");

			await harness.session.rewindLastUserMessage();
			harness.setResponses([fauxAssistantMessage("retried response")]);
			await harness.session.continueLastUserMessage();

			expect(getUserTexts(harness)).toEqual(["first", "second"]);
			expect(getAssistantTexts(harness)).toEqual(["first response", "retried response"]);
		} finally {
			harness.cleanup();
		}
	});

	it("keeps the only user message when it starts the conversation", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("response")]);
			await harness.session.prompt("only message");

			const result = await harness.session.rewindLastUserMessage();

			expect(result).toBe("only message");
			expect(harness.session.messages.map((message) => message.role)).toEqual(["system", "user"]);
			const userEntry = harness.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "user");
			expect(harness.sessionManager.getLeafId()).toBe(userEntry?.id);
		} finally {
			harness.cleanup();
		}
	});

	it("keeps the message images", async () => {
		const harness = await createHarness();
		try {
			const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
			const entryId = harness.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "look" }, image],
				timestamp: Date.now(),
			});

			const result = await harness.session.rewindLastUserMessage();

			expect(result).toBe("look");
			expect(harness.sessionManager.getLeafId()).toBe(entryId);
			const keptEntry = harness.sessionManager.getEntry(entryId);
			expect(keptEntry?.type).toBe("message");
			if (keptEntry?.type !== "message" || keptEntry.message.role !== "user") {
				throw new Error("expected a user message entry");
			}
			expect(keptEntry.message.content).toEqual([{ type: "text", text: "look" }, image]);
		} finally {
			harness.cleanup();
		}
	});

	it("returns undefined when the branch has no user message", async () => {
		const harness = await createHarness();
		try {
			await expect(harness.session.rewindLastUserMessage()).resolves.toBeUndefined();
			await expect(harness.session.continueLastUserMessage()).rejects.toThrow("No user message to retry");
		} finally {
			harness.cleanup();
		}
	});

	it("rejects while a response is active without changing the branch", async () => {
		const harness = await createHarness();
		try {
			harness.setResponses([fauxAssistantMessage("first response")]);
			await harness.session.prompt("first");
			let rewindError: unknown;
			let continueError: unknown;
			let leafUnchanged = false;

			harness.setResponses([
				async () => {
					const activeLeafId = harness.sessionManager.getLeafId();
					rewindError = await harness.session.rewindLastUserMessage().catch((error) => error);
					continueError = await harness.session.continueLastUserMessage().catch((error) => error);
					leafUnchanged = harness.sessionManager.getLeafId() === activeLeafId;
					return fauxAssistantMessage("second response");
				},
			]);
			await harness.session.prompt("second");

			expect(rewindError).toEqual(new Error("Wait for the current response to finish before retrying."));
			expect(continueError).toEqual(new Error("Wait for the current response to finish before retrying."));
			expect(leafUnchanged).toBe(true);
		} finally {
			harness.cleanup();
		}
	});
});
