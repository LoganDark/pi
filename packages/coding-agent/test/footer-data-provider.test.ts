import { execFile, spawnSync } from "child_process";
import { existsSync, type FSWatcher, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let resolvedBranch = "main";

vi.mock("child_process", () => ({
	execFile: vi.fn(
		(
			_command: string,
			args: readonly string[],
			_options: unknown,
			callback: (error: Error | null, stdout: string, stderr: string) => void,
		) => {
			if (args[1] === "symbolic-ref") {
				setTimeout(
					() =>
						callback(
							resolvedBranch ? null : new Error("detached"),
							resolvedBranch ? `${resolvedBranch}\n` : "",
							"",
						),
					0,
				);
				return;
			}
			setTimeout(() => callback(new Error("unsupported"), "", ""), 0);
		},
	),
	spawnSync: vi.fn((_command: string, args: readonly string[]) => {
		if (args[1] === "symbolic-ref") {
			return { status: resolvedBranch ? 0 : 1, stdout: resolvedBranch ? `${resolvedBranch}\n` : "", stderr: "" };
		}
		return { status: 1, stdout: "", stderr: "" };
	}),
}));

import { FooterDataProvider } from "../src/core/footer-data-provider.ts";

type WorktreeFixture = {
	worktreeDir: string;
	reftableDir: string;
};

function createPlainReftableRepo(tempDir: string): string {
	const repoDir = join(tempDir, "repo");
	mkdirSync(join(repoDir, ".git", "reftable"), { recursive: true });
	writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
	return repoDir;
}

function createPlainRepo(tempDir: string): string {
	const repoDir = join(tempDir, "repo");
	mkdirSync(join(repoDir, ".git"), { recursive: true });
	writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
	return repoDir;
}

function createReftableWorktree(tempDir: string): WorktreeFixture {
	const repoDir = join(tempDir, "repo");
	const commonGitDir = join(repoDir, ".git");
	const gitDir = join(commonGitDir, "worktrees", "src");
	const worktreeDir = join(tempDir, "worktree");
	const reftableDir = join(commonGitDir, "reftable");

	mkdirSync(gitDir, { recursive: true });
	mkdirSync(reftableDir, { recursive: true });
	mkdirSync(worktreeDir, { recursive: true });

	writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`);
	writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/.invalid\n");
	writeFileSync(join(gitDir, "commondir"), "../..\n");
	writeFileSync(join(reftableDir, "tables.list"), "0\n");

	return { worktreeDir, reftableDir };
}

function emitReftableChange(provider: FooterDataProvider): void {
	const { reftableWatcher } = provider as unknown as { reftableWatcher: FSWatcher | null };
	expect(reftableWatcher).not.toBeNull();
	reftableWatcher?.emit("change", "change", "tables.list");
}

/** A provider whose detectAsync() stays pending until finishDetect() is called. */
function createSlowVcsProvider(name = "slow") {
	const slow = {
		reportChange: () => {},
		finishDetect: () => {},
		provider: {
			name,
			detect: (cwd: string) => cwd,
			detectAsync: vi.fn(
				(cwd: string) =>
					new Promise<string | null>((resolve) => {
						slow.finishDetect = () => resolve(cwd);
					}),
			),
			watch: (_cwd: string, onChange: () => void) => {
				slow.reportChange = onChange;
				return { dispose: () => {} };
			},
		},
	};
	return slow;
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
	const startedAt = Date.now();
	while (!condition()) {
		if (Date.now() - startedAt > timeoutMs) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("FooterDataProvider reftable branch detection", () => {
	let originalCwd: string;
	let tempDir: string;

	beforeEach(() => {
		originalCwd = process.cwd();
		tempDir = mkdtempSync(join(tmpdir(), "footer-data-provider-"));
		resolvedBranch = "main";
		vi.mocked(spawnSync).mockClear();
		vi.mocked(execFile).mockClear();
	});

	afterEach(() => {
		process.chdir(originalCwd);
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("uses HEAD directly in a regular repo from a nested directory", () => {
		const repoDir = createPlainRepo(tempDir);
		const nestedDir = join(repoDir, "src", "nested");
		mkdirSync(nestedDir, { recursive: true });
		process.chdir(nestedDir);

		const provider = new FooterDataProvider(nestedDir);
		try {
			expect(provider.getVcsMessage()).toBe("main");
			expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
		}
	});

	it("resolves the branch via git when HEAD is .invalid in a reftable repo", () => {
		const repoDir = createPlainReftableRepo(tempDir);
		process.chdir(repoDir);

		const provider = new FooterDataProvider(repoDir);
		try {
			expect(provider.getVcsMessage()).toBe("main");
			expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
				"git",
				["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
				expect.objectContaining({
					cwd: expect.stringMatching(/repo$/),
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}),
			);
		} finally {
			provider.dispose();
		}
	});

	it("resolves the branch via git in a reftable-backed worktree", () => {
		const { worktreeDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getVcsMessage()).toBe("main");
		} finally {
			provider.dispose();
		}
	});

	it("treats an unresolved .invalid reftable HEAD as detached", () => {
		const repoDir = createPlainReftableRepo(tempDir);
		process.chdir(repoDir);
		resolvedBranch = "";

		const provider = new FooterDataProvider(repoDir);
		try {
			expect(provider.getVcsMessage()).toBe("detached");
		} finally {
			provider.dispose();
		}
	});

	// Drive debounce behavior explicitly; native fs.watch delivery can race watcher startup.
	it("does not notify listeners when reftable updates keep the same branch", async () => {
		vi.useFakeTimers();
		const { worktreeDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getVcsMessage()).toBe("main");
			vi.mocked(spawnSync).mockClear();
			const onVcsMessageChange = vi.fn();
			provider.onVcsMessageChange(onVcsMessageChange);

			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(501);

			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
			expect(provider.getVcsMessage()).toBe("main");
			expect(onVcsMessageChange).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("debounces rapid reftable updates into a single async refresh", async () => {
		vi.useFakeTimers();
		const { worktreeDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getVcsMessage()).toBe("main");
			vi.mocked(execFile).mockClear();

			emitReftableChange(provider);
			emitReftableChange(provider);
			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(499);
			expect(vi.mocked(execFile)).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(650);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("updates the cached branch when the reftable directory changes", async () => {
		const { worktreeDir, reftableDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			expect(provider.getVcsMessage()).toBe("main");
			resolvedBranch = "foo";
			const onVcsMessageChange = vi.fn();
			provider.onVcsMessageChange(onVcsMessageChange);

			writeFileSync(join(reftableDir, "tables.list"), "1\n");
			// Real fs watcher events can arrive late under full-suite load.
			await waitFor(() => vi.mocked(execFile).mock.calls.length === 1, 10_000);
			await waitFor(() => provider.getVcsMessage() === "foo", 10_000);

			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			expect(provider.getVcsMessage()).toBe("foo");
			expect(onVcsMessageChange).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
		}
	});

	it("retries git watchers 5 seconds after an async fs.watch error", async () => {
		vi.useFakeTimers();
		const repoDir = createPlainRepo(tempDir);
		process.chdir(repoDir);

		const provider = new FooterDataProvider(repoDir);
		try {
			const providerWithInternals = provider as unknown as {
				headWatcher: FSWatcher | null;
			};
			const originalWatcher = providerWithInternals.headWatcher;
			expect(originalWatcher).not.toBeNull();
			expect(originalWatcher?.listenerCount("error")).toBeGreaterThan(0);

			originalWatcher?.emit("error", new Error("simulated EMFILE"));
			expect(providerWithInternals.headWatcher).toBeNull();

			await vi.advanceTimersByTimeAsync(4999);
			expect(providerWithInternals.headWatcher).toBeNull();

			await vi.advanceTimersByTimeAsync(1);
			expect(providerWithInternals.headWatcher).not.toBeNull();
			expect(providerWithInternals.headWatcher).not.toBe(originalWatcher);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});
});

describe("FooterDataProvider VCS providers", () => {
	let tempDir: string;
	let repoDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "footer-data-provider-"));
		repoDir = createPlainRepo(tempDir);
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("shows the first registered provider that applies, before git", () => {
		const provider = new FooterDataProvider(repoDir);
		try {
			const detectedDirs: string[] = [];
			provider.registerVcsProvider({
				name: "none",
				detect: (cwd) => {
					detectedDirs.push(cwd);
					return null;
				},
			});
			expect(provider.getVcsMessage()).toBe("main");
			expect(detectedDirs).toEqual([repoDir]);

			provider.registerVcsProvider({ name: "jj", detect: () => "abc123" });
			provider.registerVcsProvider({ name: "later", detect: () => "unused" });
			expect(provider.getVcsMessage()).toBe("abc123");
		} finally {
			provider.dispose();
		}
	});

	it("falls through to git when a provider throws", () => {
		const provider = new FooterDataProvider(repoDir);
		try {
			provider.registerVcsProvider({
				name: "broken",
				detect: () => {
					throw new Error("boom");
				},
			});
			expect(provider.getVcsMessage()).toBe("main");
		} finally {
			provider.dispose();
		}
	});

	it("notifies listeners on register and unregister, and restores git", () => {
		const provider = new FooterDataProvider(repoDir);
		try {
			const onVcsMessageChange = vi.fn();
			provider.onVcsMessageChange(onVcsMessageChange);

			provider.registerVcsProvider({ name: "jj", detect: () => "abc123" });
			expect(onVcsMessageChange).toHaveBeenCalledTimes(1);
			expect(provider.getVcsMessage()).toBe("abc123");

			provider.unregisterVcsProvider("unknown");
			expect(onVcsMessageChange).toHaveBeenCalledTimes(1);

			provider.unregisterVcsProvider("jj");
			expect(onVcsMessageChange).toHaveBeenCalledTimes(2);
			expect(provider.getVcsMessage()).toBe("main");
		} finally {
			provider.dispose();
		}
	});

	it("refreshes through detectAsync when a provider's watch reports a change", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			let message = "abc123";
			let reportChange = () => {};
			const detect = vi.fn(() => message);
			const detectAsync = vi.fn(async () => message);
			provider.registerVcsProvider({
				name: "jj",
				detect,
				detectAsync,
				watch: (cwd, onChange) => {
					expect(cwd).toBe(repoDir);
					reportChange = onChange;
					return { dispose: () => {} };
				},
			});
			expect(provider.getVcsMessage()).toBe("abc123");
			detect.mockClear();
			const onVcsMessageChange = vi.fn();
			provider.onVcsMessageChange(onVcsMessageChange);

			message = "def456";
			reportChange();
			reportChange();
			await vi.advanceTimersByTimeAsync(501);

			expect(detectAsync).toHaveBeenCalledTimes(1);
			expect(detect).not.toHaveBeenCalled();
			expect(provider.getVcsMessage()).toBe("def456");
			expect(onVcsMessageChange).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("discards a refresh that was in flight when the cwd changed", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			const slow = createSlowVcsProvider();
			provider.registerVcsProvider(slow.provider);
			expect(provider.getVcsMessage()).toBe(repoDir);

			slow.reportChange();
			await vi.advanceTimersByTimeAsync(501);
			provider.setCwd(tempDir);
			expect(provider.getVcsMessage()).toBe(tempDir);
			slow.finishDetect();
			await vi.advanceTimersByTimeAsync(0);

			expect(provider.getVcsMessage()).toBe(tempDir);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("discards a refresh that was in flight when its provider was unregistered", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			const slow = createSlowVcsProvider();
			provider.registerVcsProvider(slow.provider);
			expect(provider.getVcsMessage()).toBe(repoDir);

			slow.reportChange();
			await vi.advanceTimersByTimeAsync(501);
			provider.unregisterVcsProvider("slow");
			slow.finishDetect();
			await vi.advanceTimersByTimeAsync(0);

			expect(provider.getVcsMessage()).toBe("main");
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("treats undefined from a provider as null", () => {
		const provider = new FooterDataProvider(repoDir);
		try {
			const detect = vi.fn(() => undefined as unknown as string | null);
			provider.registerVcsProvider({ name: "untyped", detect });

			expect(provider.getVcsMessage()).toBe("main");
			expect(provider.getVcsMessage()).toBe("main");
			expect(detect).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
		}
	});

	it("keeps refreshing after a provider whose detectAsync never settles is unregistered", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			const hung = createSlowVcsProvider("hung");
			provider.registerVcsProvider(hung.provider);
			expect(provider.getVcsMessage()).toBe(repoDir);
			hung.reportChange();
			await vi.advanceTimersByTimeAsync(501);
			expect(hung.provider.detectAsync).toHaveBeenCalledTimes(1);

			provider.unregisterVcsProvider("hung");
			expect(provider.getVcsMessage()).toBe("main");
			writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/other\n");
			const { headWatcher } = provider as unknown as { headWatcher: FSWatcher | null };
			headWatcher?.emit("change", "change", "HEAD");
			await vi.advanceTimersByTimeAsync(501);

			expect(provider.getVcsMessage()).toBe("other");
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("does not let a stale refresh end a newer one", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			const stale = createSlowVcsProvider("stale");
			provider.registerVcsProvider(stale.provider);
			provider.getVcsMessage();
			stale.reportChange();
			await vi.advanceTimersByTimeAsync(501);

			provider.unregisterVcsProvider("stale");
			const current = createSlowVcsProvider("current");
			provider.registerVcsProvider(current.provider);
			provider.getVcsMessage();
			current.reportChange();
			await vi.advanceTimersByTimeAsync(501);
			expect(current.provider.detectAsync).toHaveBeenCalledTimes(1);

			stale.finishDetect();
			current.reportChange();
			await vi.advanceTimersByTimeAsync(501);

			expect(current.provider.detectAsync).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("stops calling providers that were cleared during a refresh", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			const first = createSlowVcsProvider("first");
			const second = createSlowVcsProvider("second");
			provider.registerVcsProvider(first.provider);
			provider.registerVcsProvider(second.provider);
			provider.getVcsMessage();
			first.reportChange();
			await vi.advanceTimersByTimeAsync(501);

			provider.clearVcsProviders();
			first.finishDetect();
			await vi.advanceTimersByTimeAsync(0);

			expect(second.provider.detectAsync).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("retries a provider watch that throws, then refreshes", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			let message: string | null = null;
			const watch = vi.fn((): { dispose(): void } => {
				if (message === null) throw new Error("no repo yet");
				return { dispose: () => {} };
			});
			provider.registerVcsProvider({ name: "jj", detect: () => message, watch });
			expect(provider.getVcsMessage()).toBe("main");
			expect(watch).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(5000);
			expect(watch).toHaveBeenCalledTimes(2);

			message = "abc123";
			await vi.advanceTimersByTimeAsync(5000);
			expect(watch).toHaveBeenCalledTimes(3);
			await vi.advanceTimersByTimeAsync(501);
			expect(provider.getVcsMessage()).toBe("abc123");

			await vi.advanceTimersByTimeAsync(5000);
			expect(watch).toHaveBeenCalledTimes(3);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("does not retry a provider watch that returns null or undefined", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			const watchNull = vi.fn(() => null);
			const watchUndefined = vi.fn(() => undefined as unknown as null);
			const watchThrows = vi.fn((): null => {
				throw new Error("cannot watch");
			});
			provider.registerVcsProvider({ name: "none", detect: () => null, watch: watchNull });
			provider.registerVcsProvider({ name: "untyped", detect: () => null, watch: watchUndefined });
			provider.registerVcsProvider({ name: "failing", detect: () => null, watch: watchThrows });

			await vi.advanceTimersByTimeAsync(5000);

			expect(watchNull).toHaveBeenCalledTimes(1);
			expect(watchUndefined).toHaveBeenCalledTimes(1);
			expect(watchThrows).toHaveBeenCalledTimes(2);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("stops retrying provider watches once providers are cleared", async () => {
		vi.useFakeTimers();
		const provider = new FooterDataProvider(repoDir);
		try {
			const watch = vi.fn((): { dispose(): void } => {
				throw new Error("no repo yet");
			});
			provider.registerVcsProvider({ name: "jj", detect: () => null, watch });

			provider.clearVcsProviders();
			await vi.advanceTimersByTimeAsync(5000);

			expect(watch).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("replaces a provider registered under the same name and stops its watch", () => {
		const provider = new FooterDataProvider(repoDir);
		try {
			const disposeFirst = vi.fn();
			provider.registerVcsProvider({
				name: "jj",
				detect: () => "first",
				watch: () => ({ dispose: disposeFirst }),
			});
			provider.registerVcsProvider({ name: "jj", detect: () => "second" });

			expect(disposeFirst).toHaveBeenCalledTimes(1);
			expect(provider.getVcsMessage()).toBe("second");
		} finally {
			provider.dispose();
		}
	});

	it("restarts provider watches in the new directory on setCwd", () => {
		const provider = new FooterDataProvider(repoDir);
		try {
			const watchedDirs: string[] = [];
			const dispose = vi.fn();
			provider.registerVcsProvider({
				name: "jj",
				detect: (cwd) => cwd,
				watch: (cwd) => {
					watchedDirs.push(cwd);
					return { dispose };
				},
			});

			provider.setCwd(tempDir);

			expect(watchedDirs).toEqual([repoDir, tempDir]);
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(provider.getVcsMessage()).toBe(tempDir);
		} finally {
			provider.dispose();
		}
	});

	it("clearVcsProviders stops every watch and restores git", () => {
		const provider = new FooterDataProvider(repoDir);
		try {
			const dispose = vi.fn();
			provider.registerVcsProvider({ name: "jj", detect: () => "abc123", watch: () => ({ dispose }) });
			expect(provider.getVcsMessage()).toBe("abc123");
			const onVcsMessageChange = vi.fn();
			provider.onVcsMessageChange(onVcsMessageChange);

			provider.clearVcsProviders();

			expect(dispose).toHaveBeenCalledTimes(1);
			expect(onVcsMessageChange).toHaveBeenCalledTimes(1);
			expect(provider.getVcsMessage()).toBe("main");
		} finally {
			provider.dispose();
		}
	});

	it("stops provider watches on dispose", () => {
		const provider = new FooterDataProvider(repoDir);
		const dispose = vi.fn();
		provider.registerVcsProvider({ name: "jj", detect: () => "abc123", watch: () => ({ dispose }) });

		provider.dispose();

		expect(dispose).toHaveBeenCalledTimes(1);
	});
});
