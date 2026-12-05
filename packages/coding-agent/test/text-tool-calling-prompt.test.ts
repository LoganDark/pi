import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import { buildSystemPrompt } from "../src/core/system-prompt.ts";
import { createHarness } from "./suite/harness.ts";

const readTool = {
	name: "read",
	description: "Read a file.",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

describe("text tool calling system prompt", () => {
	test("text mode advertises the protocol and the declared tools", () => {
		const prompt = buildSystemPrompt({
			cwd: "/tmp",
			selectedTools: ["read"],
			tools: [readTool],
			toolCalling: "text",
			contextFiles: [],
			skills: [],
		});
		expect(prompt).toContain("<tool_calling>");
		expect(prompt).toContain("```tool_call");
		expect(prompt).toContain("- read: Read a file.");
		expect(prompt).not.toContain("Additional tools may be available.");
	});

	test("none mode has no protocol, no tool list, and no additional-tools line", () => {
		const prompt = buildSystemPrompt({
			cwd: "/tmp",
			selectedTools: ["read"],
			tools: [readTool],
			toolSnippets: { read: "Read a file." },
			toolCalling: "none",
			contextFiles: [],
			skills: [],
		});
		expect(prompt).toContain("<tools>\n(none)\n</tools>");
		expect(prompt).not.toContain("<tool_calling>");
		expect(prompt).not.toContain("Additional tools may be available.");
		expect(prompt).not.toContain("- read: Read a file.");
		expect(prompt.startsWith("You are an assistant running inside pi")).toBe(true);
	});

	test("native mode keeps the existing tool list", () => {
		const prompt = buildSystemPrompt({
			cwd: "/tmp",
			selectedTools: ["read"],
			toolSnippets: { read: "Read a file." },
			toolCalling: "native",
			contextFiles: [],
			skills: [],
		});
		expect(prompt).toContain("- read: Read a file.");
		expect(prompt).toContain("Additional tools may be available.");
		expect(prompt).not.toContain("<tool_calling>");
	});
});

describe("text tool calling prompt updates", () => {
	test("follows a model switch without restarting the session", async () => {
		const harness = await createHarness({ models: [{ id: "text-model" }, { id: "native-model" }] });
		try {
			const textModel = harness.getModel("text-model");
			const nativeModel = harness.getModel("native-model");
			if (!textModel || !nativeModel) throw new Error("missing faux models");
			Object.assign(textModel, { compat: { toolCalling: "text" } });
			Object.assign(nativeModel, { compat: { toolCalling: "native" } });

			await harness.session.setModel(textModel);
			expect(harness.session.systemPrompt).toContain("<tool_calling>");
			expect(harness.session.systemPrompt).toContain("- read:");

			harness.setResponses([fauxAssistantMessage("one")]);
			await harness.session.prompt("one");
			const textSections = harness.session.messages.find((message) => message.role === "system");
			expect(textSections?.role === "system" ? textSections.sections?.tools : undefined).toContain("<tool_calling>");

			await harness.session.setModel(nativeModel);
			expect(harness.session.systemPrompt).not.toContain("<tool_calling>");
			expect(harness.session.systemPrompt).toContain("Additional tools may be available.");

			harness.setResponses([fauxAssistantMessage("two")]);
			await harness.session.prompt("two");
			const latestSystem = harness.session.messages.findLast((message) => message.role === "system");
			expect(latestSystem?.role === "system" ? latestSystem.sections?.tools : undefined).toContain(
				"Additional tools may be available.",
			);
		} finally {
			harness.cleanup();
		}
	});
});
