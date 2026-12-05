import { describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type RetryContext = {
	session: {
		isStreaming: boolean;
		isCompacting: boolean;
		abort(): Promise<void>;
		rewindLastResponse(): Promise<string | undefined>;
		continueLastResponse(): Promise<void>;
	};
	editor: { getText(): string; setText(text: string): void };
	chatContainer: { clear(): void };
	restoreQueuedMessagesToEditor(): void;
	renderInitialMessages(): void;
	ui: { requestRender(): void };
	showError(message: string): void;
};

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => void };
	editor: { setText(text: string): void };
	handleRetryCommand(): Promise<void>;
};

type InteractiveModePrototype = {
	handleRetryCommand(this: RetryContext): Promise<void>;
	setupEditorSubmitHandler(this: SubmitContext): void;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

function createRetryContext(
	overrides: {
		rewind?: RetryContext["session"]["rewindLastResponse"];
		continueResponse?: RetryContext["session"]["continueLastResponse"];
	} = {},
): RetryContext & {
	rewind: ReturnType<typeof vi.fn>;
	continueResponse: ReturnType<typeof vi.fn>;
	clear: ReturnType<typeof vi.fn>;
	render: ReturnType<typeof vi.fn>;
	requestRender: ReturnType<typeof vi.fn>;
	restore: ReturnType<typeof vi.fn>;
	abort: ReturnType<typeof vi.fn>;
	showError: ReturnType<typeof vi.fn>;
	setText: ReturnType<typeof vi.fn>;
} {
	const rewind = vi.fn(overrides.rewind ?? (async () => "message"));
	const continueResponse = vi.fn(overrides.continueResponse ?? (async () => {}));
	const clear = vi.fn();
	const render = vi.fn();
	const requestRender = vi.fn();
	const restore = vi.fn();
	const abort = vi.fn(async () => {});
	const showError = vi.fn();
	const setText = vi.fn();

	return {
		session: {
			isStreaming: false,
			isCompacting: false,
			abort,
			rewindLastResponse: rewind,
			continueLastResponse: continueResponse,
		},
		editor: { getText: () => "", setText },
		chatContainer: { clear },
		restoreQueuedMessagesToEditor: restore,
		renderInitialMessages: render,
		ui: { requestRender },
		showError,
		rewind,
		continueResponse,
		clear,
		render,
		requestRender,
		restore,
		abort,
		setText,
	};
}

describe("InteractiveMode /retry", () => {
	it("rewinds, re-renders, and continues the last user message", async () => {
		const context = createRetryContext();

		await interactiveModePrototype.handleRetryCommand.call(context);

		expect(context.session.rewindLastResponse).toHaveBeenCalledOnce();
		expect(context.clear).toHaveBeenCalledOnce();
		expect(context.render).toHaveBeenCalledOnce();
		expect(context.requestRender).toHaveBeenCalled();
		expect(context.continueResponse).toHaveBeenCalledOnce();
		expect(context.clear.mock.invocationCallOrder[0]).toBeLessThan(
			context.continueResponse.mock.invocationCallOrder[0]!,
		);
		expect(context.showError).not.toHaveBeenCalled();
	});

	it("aborts the active response and restores queued input first", async () => {
		const context = createRetryContext();
		context.session.isStreaming = true;

		await interactiveModePrototype.handleRetryCommand.call(context);

		expect(context.restore).toHaveBeenCalledOnce();
		expect(context.abort).toHaveBeenCalledOnce();
		expect(context.abort.mock.invocationCallOrder[0]).toBeLessThan(context.rewind.mock.invocationCallOrder[0]!);
	});

	it("retries the context when there is no user message", async () => {
		const context = createRetryContext({ rewind: vi.fn(async () => undefined) });

		await interactiveModePrototype.handleRetryCommand.call(context);

		expect(context.clear).toHaveBeenCalledOnce();
		expect(context.render).toHaveBeenCalledOnce();
		expect(context.continueResponse).toHaveBeenCalledOnce();
		expect(context.showError).not.toHaveBeenCalled();
	});

	it("does not rewind while compaction is running", async () => {
		const context = createRetryContext();
		context.session.isCompacting = true;

		await interactiveModePrototype.handleRetryCommand.call(context);

		expect(context.showError).toHaveBeenCalledWith(
			"Wait for the current compaction or tree navigation to finish before retrying.",
		);
		expect(context.session.rewindLastResponse).not.toHaveBeenCalled();
	});

	it("restores the message to the editor when the new response cannot start", async () => {
		const context = createRetryContext({
			continueResponse: vi.fn(async () => {
				throw new Error("No API key found");
			}),
		});

		await interactiveModePrototype.handleRetryCommand.call(context);

		expect(context.setText).toHaveBeenCalledWith("message");
		expect(context.showError).toHaveBeenCalledWith("No API key found");
	});

	it("is dispatched by the editor submit handler", async () => {
		const handleRetryCommand = vi.fn(async () => {});
		const setText = vi.fn();
		const context: SubmitContext = {
			defaultEditor: {},
			editor: { setText },
			handleRetryCommand,
		};

		interactiveModePrototype.setupEditorSubmitHandler.call(context);
		await context.defaultEditor.onSubmit?.("/retry");

		expect(setText).toHaveBeenCalledWith("");
		expect(handleRetryCommand).toHaveBeenCalledOnce();
	});
});
