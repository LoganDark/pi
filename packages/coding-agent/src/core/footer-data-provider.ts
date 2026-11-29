import { type ExecFileException, execFile, spawnSync } from "child_process";
import { existsSync, type FSWatcher, readFileSync, type Stats, statSync, unwatchFile, watchFile } from "fs";
import { dirname, join, resolve } from "path";
import { closeWatcher, createWatchRetry, watchWithErrorHandler } from "../utils/fs-watch.ts";
import { isWSL } from "../utils/wsl.ts";

export type GitPaths = {
	repoDir: string;
	commonGitDir: string;
	headPath: string;
};

/**
 * Find git metadata paths by walking up from cwd.
 * Handles both regular git repos (.git is a directory) and worktrees (.git is a file).
 */
export function findGitPaths(cwd: string): GitPaths | null {
	let dir = cwd;
	while (true) {
		const gitPath = join(dir, ".git");
		if (existsSync(gitPath)) {
			try {
				const stat = statSync(gitPath);
				if (stat.isFile()) {
					const content = readFileSync(gitPath, "utf8").trim();
					if (content.startsWith("gitdir: ")) {
						const gitDir = resolve(dir, content.slice(8).trim());
						const headPath = join(gitDir, "HEAD");
						if (!existsSync(headPath)) return null;
						const commonDirPath = join(gitDir, "commondir");
						const commonGitDir = existsSync(commonDirPath)
							? resolve(gitDir, readFileSync(commonDirPath, "utf8").trim())
							: gitDir;
						return { repoDir: dir, commonGitDir, headPath };
					}
				} else if (stat.isDirectory()) {
					const headPath = join(gitPath, "HEAD");
					if (!existsSync(headPath)) return null;
					return { repoDir: dir, commonGitDir: gitPath, headPath };
				}
			} catch {
				return null;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** Ask git for the current branch. Returns null on detached HEAD or if git is unavailable. */
function resolveBranchWithGitSync(repoDir: string): string | null {
	const result = spawnSync("git", ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"], {
		cwd: repoDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	const branch = result.status === 0 ? result.stdout.trim() : "";
	return branch || null;
}

/** Ask git for the current branch asynchronously. Returns null on detached HEAD or if git is unavailable. */
function resolveBranchWithGitAsync(repoDir: string): Promise<string | null> {
	return new Promise((resolvePromise) => {
		execFile(
			"git",
			["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
			{
				cwd: repoDir,
				encoding: "utf8",
			},
			(error: ExecFileException | null, stdout: string) => {
				if (error) {
					resolvePromise(null);
					return;
				}
				const branch = stdout.trim();
				resolvePromise(branch || null);
			},
		);
	});
}

function isWindowsMountedRepoPath(repoDir: string): boolean {
	return /^\/mnt\/[a-z](?:\/|$)/i.test(repoDir);
}

function shouldPollGitHead(repoDir: string): boolean {
	return isWSL() && isWindowsMountedRepoPath(repoDir);
}

/**
 * A VCS provider registered by an extension.
 * Providers are tried in registration order; the first non-null detect() result wins.
 * The built-in git detection runs last.
 */
export interface VcsProvider {
	/** Unique name, e.g. "jj" */
	name: string;
	/** Return a display string for the VCS state at `cwd`, or null if this provider doesn't apply. */
	detect(cwd: string): string | null;
	/** Optional async detection for watch-triggered refreshes. Falls back to detect() if not provided. */
	detectAsync?(cwd: string): Promise<string | null>;
	/**
	 * Optional: start watching for changes. Returns a dispose function, or null if there is nothing to watch.
	 * Retried every 5 seconds if it throws.
	 */
	watch?(cwd: string, onChange: () => void): { dispose(): void } | null;
}

/**
 * Provides VCS message and extension statuses - data not otherwise accessible to extensions.
 * Context usage on ctx.getContextUsage(), token stats on ctx.sessionManager.getEntries(), model info on ctx.model.
 */
export class FooterDataProvider {
	private cwd: string;
	private static readonly WATCH_DEBOUNCE_MS = 500;

	private extensionStatuses = new Map<string, string>();
	private cachedVcsMessage: string | null | undefined = undefined;
	private vcsMessageGeneration = 0;
	private gitPaths: GitPaths | null | undefined = undefined;
	private headWatcher: FSWatcher | null = null;
	private headWatchFilePath: string | null = null;
	private headWatchFileListener: ((current: Stats, previous: Stats) => void) | null = null;
	private reftableWatcher: FSWatcher | null = null;
	private reftableTablesListWatcher: FSWatcher | null = null;
	private reftableTablesListPath: string | null = null;
	private vcsMessageChangeCallbacks = new Set<() => void>();
	private availableProviderCount = 0;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private gitWatcherRetry = createWatchRetry(() => this.setupGitWatcher());
	private refreshInFlight = false;
	private refreshPending = false;
	private disposed = false;
	private vcsProviders: VcsProvider[] = [];
	private vcsProviderWatches = new Map<VcsProvider, { dispose(): void }>();
	private failedVcsProviderWatches = new Set<VcsProvider>();
	private vcsProviderWatchRetry = createWatchRetry(() => this.retryVcsProviderWatches());

	constructor(cwd: string) {
		this.cwd = cwd;
		this.gitPaths = findGitPaths(cwd);
		this.setupGitWatcher();
	}

	/** Register a VCS provider. Custom providers are tried before git. */
	registerVcsProvider(provider: VcsProvider): void {
		this.removeVcsProvider(provider.name);
		this.vcsProviders.push(provider);
		this.watchVcsProvider(provider);
		this.invalidateVcsMessage();
	}

	/** Unregister a previously registered VCS provider by name. */
	unregisterVcsProvider(name: string): void {
		if (!this.removeVcsProvider(name)) return;
		this.invalidateVcsMessage();
	}

	/** Internal: clear VCS providers */
	clearVcsProviders(): void {
		if (this.vcsProviders.length === 0) return;
		this.clearVcsProviderWatches();
		this.vcsProviders = [];
		this.invalidateVcsMessage();
	}

	/** Current VCS display string, null if no VCS detected. May be branch name, change ID, "detached", etc. */
	getVcsMessage(): string | null {
		if (this.cachedVcsMessage === undefined) {
			this.cachedVcsMessage = this.resolveVcsMessageSync();
		}
		return this.cachedVcsMessage;
	}

	/** Extension status texts set via ctx.ui.setStatus() */
	getExtensionStatuses(): ReadonlyMap<string, string> {
		return this.extensionStatuses;
	}

	/** Subscribe to VCS message changes. Returns unsubscribe function. */
	onVcsMessageChange(callback: () => void): () => void {
		this.vcsMessageChangeCallbacks.add(callback);
		return () => this.vcsMessageChangeCallbacks.delete(callback);
	}

	/** Internal: set extension status */
	setExtensionStatus(key: string, text: string | undefined): void {
		if (text === undefined) {
			this.extensionStatuses.delete(key);
		} else {
			this.extensionStatuses.set(key, text);
		}
	}

	/** Internal: clear extension statuses */
	clearExtensionStatuses(): void {
		this.extensionStatuses.clear();
	}

	/** Number of unique providers with available models (for footer display) */
	getAvailableProviderCount(): number {
		return this.availableProviderCount;
	}

	/** Internal: update available provider count */
	setAvailableProviderCount(count: number): void {
		this.availableProviderCount = count;
	}

	setCwd(cwd: string): void {
		if (this.cwd === cwd) {
			return;
		}

		this.cwd = cwd;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.clearGitWatchers();
		this.clearVcsProviderWatches();
		this.gitPaths = findGitPaths(cwd);
		this.setupGitWatcher();
		for (const provider of this.vcsProviders) this.watchVcsProvider(provider);
		this.invalidateVcsMessage();
	}

	/** Internal: cleanup */
	dispose(): void {
		this.disposed = true;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.clearGitWatchers();
		this.clearVcsProviderWatches();
		this.vcsMessageChangeCallbacks.clear();
	}

	private notifyVcsMessageChange(): void {
		for (const cb of this.vcsMessageChangeCallbacks) cb();
	}

	private invalidateVcsMessage(): void {
		this.cachedVcsMessage = undefined;
		this.vcsMessageGeneration++;
		this.refreshInFlight = false;
		this.refreshPending = false;
		this.notifyVcsMessageChange();
	}

	private scheduleRefresh(): void {
		if (this.disposed || this.refreshTimer) return;
		if (this.refreshInFlight) {
			this.refreshPending = true;
			return;
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			void this.refreshVcsMessageAsync();
		}, FooterDataProvider.WATCH_DEBOUNCE_MS);
	}

	private async refreshVcsMessageAsync(): Promise<void> {
		if (this.disposed) return;
		if (this.refreshInFlight) {
			this.refreshPending = true;
			return;
		}

		this.refreshInFlight = true;
		const generation = this.vcsMessageGeneration;
		try {
			const nextVcsMessage = await this.resolveVcsMessageAsync();
			if (this.disposed) return;
			// Stale: providers or cwd changed during the refresh
			if (generation !== this.vcsMessageGeneration) return;
			if (this.cachedVcsMessage !== undefined && this.cachedVcsMessage !== nextVcsMessage) {
				this.cachedVcsMessage = nextVcsMessage;
				this.notifyVcsMessageChange();
				return;
			}
			this.cachedVcsMessage = nextVcsMessage;
		} finally {
			// A stale refresh must not touch the state of a newer one
			if (generation === this.vcsMessageGeneration) {
				this.refreshInFlight = false;
				if (this.refreshPending && !this.disposed) {
					this.refreshPending = false;
					this.scheduleRefresh();
				}
			}
		}
	}

	private resolveVcsMessageSync(): string | null {
		for (const provider of this.vcsProviders) {
			try {
				const message = provider.detect(this.cwd);
				// Untyped extensions may return undefined
				if (message != null) return message;
			} catch {
				// ignore errors from custom providers
			}
		}
		return this.resolveGitBranchSync();
	}

	private async resolveVcsMessageAsync(): Promise<string | null> {
		const generation = this.vcsMessageGeneration;
		for (const provider of this.vcsProviders) {
			let message: string | null | undefined;
			try {
				message = provider.detectAsync ? await provider.detectAsync(this.cwd) : provider.detect(this.cwd);
			} catch {
				// ignore errors from custom providers
			}
			// Stale: stop calling providers, the caller discards the result
			if (generation !== this.vcsMessageGeneration) return null;
			if (message != null) return message;
		}
		return this.resolveGitBranchAsync();
	}

	private removeVcsProvider(name: string): boolean {
		const index = this.vcsProviders.findIndex((provider) => provider.name === name);
		if (index < 0) return false;
		const [provider] = this.vcsProviders.splice(index, 1);
		this.unwatchVcsProvider(provider);
		return true;
	}

	private watchVcsProvider(provider: VcsProvider): void {
		if (!provider.watch) return;
		try {
			const watch = provider.watch(this.cwd, () => this.scheduleRefresh());
			this.failedVcsProviderWatches.delete(provider);
			// Untyped extensions may return undefined
			if (watch != null) this.vcsProviderWatches.set(provider, watch);
		} catch {
			this.failedVcsProviderWatches.add(provider);
			if (!this.disposed) this.vcsProviderWatchRetry.schedule();
		}
	}

	private retryVcsProviderWatches(): void {
		for (const provider of this.failedVcsProviderWatches) {
			this.watchVcsProvider(provider);
			if (this.vcsProviderWatches.has(provider)) this.scheduleRefresh();
		}
	}

	private unwatchVcsProvider(provider: VcsProvider): void {
		this.failedVcsProviderWatches.delete(provider);
		const watch = this.vcsProviderWatches.get(provider);
		if (!watch) return;
		this.vcsProviderWatches.delete(provider);
		try {
			watch.dispose();
		} catch {
			// ignore errors during cleanup
		}
	}

	private clearVcsProviderWatches(): void {
		for (const provider of this.vcsProviders) this.unwatchVcsProvider(provider);
		this.vcsProviderWatchRetry.cancel();
	}

	private resolveGitBranchSync(): string | null {
		try {
			if (!this.gitPaths) return null;
			const content = readFileSync(this.gitPaths.headPath, "utf8").trim();
			if (content.startsWith("ref: refs/heads/")) {
				const branch = content.slice(16);
				return branch === ".invalid" ? (resolveBranchWithGitSync(this.gitPaths.repoDir) ?? "detached") : branch;
			}
			return "detached";
		} catch {
			return null;
		}
	}

	private async resolveGitBranchAsync(): Promise<string | null> {
		try {
			if (!this.gitPaths) return null;
			const content = readFileSync(this.gitPaths.headPath, "utf8").trim();
			if (content.startsWith("ref: refs/heads/")) {
				const branch = content.slice(16);
				return branch === ".invalid"
					? ((await resolveBranchWithGitAsync(this.gitPaths.repoDir)) ?? "detached")
					: branch;
			}
			return "detached";
		} catch {
			return null;
		}
	}

	private clearGitWatchers(): void {
		closeWatcher(this.headWatcher);
		this.headWatcher = null;
		if (this.headWatchFilePath && this.headWatchFileListener) {
			unwatchFile(this.headWatchFilePath, this.headWatchFileListener);
			this.headWatchFilePath = null;
			this.headWatchFileListener = null;
		}
		closeWatcher(this.reftableWatcher);
		this.reftableWatcher = null;
		closeWatcher(this.reftableTablesListWatcher);
		this.reftableTablesListWatcher = null;
		if (this.reftableTablesListPath) {
			unwatchFile(this.reftableTablesListPath);
			this.reftableTablesListPath = null;
		}
		this.gitWatcherRetry.cancel();
	}

	private handleGitWatcherError(): void {
		this.clearGitWatchers();
		if (!this.disposed) this.gitWatcherRetry.schedule();
	}

	private setupGitWatcher(): void {
		this.clearGitWatchers();
		if (!this.gitPaths) return;

		const pollGitHead = shouldPollGitHead(this.gitPaths.repoDir);

		// Watch the directory containing HEAD, not HEAD itself.
		// Git uses atomic writes (write temp, rename over HEAD), which changes the inode.
		// fs.watch on a file stops working after the inode changes.
		this.headWatcher = watchWithErrorHandler(
			dirname(this.gitPaths.headPath),
			(_eventType, filename) => {
				if (!filename || filename === "HEAD") {
					this.scheduleRefresh();
				}
			},
			() => this.handleGitWatcherError(),
		);
		if (pollGitHead) {
			this.headWatchFilePath = this.gitPaths.headPath;
			this.headWatchFileListener = (current, previous) => {
				if (
					current.mtimeMs !== previous.mtimeMs ||
					current.ctimeMs !== previous.ctimeMs ||
					current.size !== previous.size
				) {
					this.scheduleRefresh();
				}
			};
			watchFile(this.headWatchFilePath, { interval: 1000 }, this.headWatchFileListener);
		}
		if (!this.headWatcher && !pollGitHead) {
			return;
		}

		// In reftable repos, branch switches update files in the reftable directory
		// instead of HEAD. Watch it separately so the footer picks up those changes.
		const reftableDir = join(this.gitPaths.commonGitDir, "reftable");
		if (existsSync(reftableDir)) {
			this.reftableWatcher = watchWithErrorHandler(
				reftableDir,
				() => {
					this.scheduleRefresh();
				},
				() => this.handleGitWatcherError(),
			);
			if (!this.reftableWatcher) {
				return;
			}

			const tablesListPath = join(reftableDir, "tables.list");
			if (existsSync(tablesListPath)) {
				this.reftableTablesListPath = tablesListPath;
				this.reftableTablesListWatcher = watchWithErrorHandler(
					tablesListPath,
					() => {
						this.scheduleRefresh();
					},
					() => this.handleGitWatcherError(),
				);
				if (!this.reftableTablesListWatcher) {
					return;
				}
				watchFile(tablesListPath, { interval: 250 }, (current, previous) => {
					if (
						current.mtimeMs !== previous.mtimeMs ||
						current.ctimeMs !== previous.ctimeMs ||
						current.size !== previous.size
					) {
						this.scheduleRefresh();
					}
				});
			}
		}
	}
}

/** Read-only view for extensions - excludes setExtensionStatus, setAvailableProviderCount and dispose */
export type ReadonlyFooterDataProvider = Pick<
	FooterDataProvider,
	"getVcsMessage" | "getExtensionStatuses" | "getAvailableProviderCount" | "onVcsMessageChange"
>;
