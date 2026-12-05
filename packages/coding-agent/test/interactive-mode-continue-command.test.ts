import { describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type ContinueContext = {
	session: { continueLastResponse(): Promise<void> };
	showError(message: string): void;
};

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => void };
	editor: { setText(text: string): void };
	handleContinueCommand(): Promise<void>;
};

type InteractiveModePrototype = {
	handleContinueCommand(this: ContinueContext): Promise<void>;
	setupEditorSubmitHandler(this: SubmitContext): void;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

describe("InteractiveMode /continue", () => {
	it("continues the last response", async () => {
		const continueLastResponse = vi.fn(async () => {});
		const showError = vi.fn();

		await interactiveModePrototype.handleContinueCommand.call({
			session: { continueLastResponse },
			showError,
		});

		expect(continueLastResponse).toHaveBeenCalledOnce();
		expect(showError).not.toHaveBeenCalled();
	});

	it("shows the session error when there is nothing to continue", async () => {
		const showError = vi.fn();
		const continueLastResponse = vi.fn(async () => {
			throw new Error("No messages to continue from");
		});

		await interactiveModePrototype.handleContinueCommand.call({
			session: { continueLastResponse },
			showError,
		});

		expect(showError).toHaveBeenCalledWith("No messages to continue from");
	});

	it("is dispatched by the editor submit handler", async () => {
		const handleContinueCommand = vi.fn(async () => {});
		const setText = vi.fn();
		const context: SubmitContext = {
			defaultEditor: {},
			editor: { setText },
			handleContinueCommand,
		};

		interactiveModePrototype.setupEditorSubmitHandler.call(context);
		await context.defaultEditor.onSubmit?.("/continue");

		expect(setText).toHaveBeenCalledWith("");
		expect(handleContinueCommand).toHaveBeenCalledOnce();
	});
});
