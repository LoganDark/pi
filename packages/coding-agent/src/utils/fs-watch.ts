import { type FSWatcher, type WatchListener, watch } from "node:fs";

export const FS_WATCH_RETRY_DELAY_MS = 5000;

export function closeWatcher(watcher: FSWatcher | null | undefined): void {
	if (!watcher) {
		return;
	}

	try {
		watcher.close();
	} catch {
		// Ignore watcher close errors
	}
}

/** Runs `retry` FS_WATCH_RETRY_DELAY_MS after schedule(). Further schedule() calls while waiting are ignored. */
export function createWatchRetry(retry: () => void): { schedule(): void; cancel(): void } {
	let timer: ReturnType<typeof setTimeout> | null = null;
	return {
		schedule() {
			if (timer) return;
			timer = setTimeout(() => {
				timer = null;
				retry();
			}, FS_WATCH_RETRY_DELAY_MS);
		},
		cancel() {
			if (timer) clearTimeout(timer);
			timer = null;
		},
	};
}

export function watchWithErrorHandler(
	path: string,
	listener: WatchListener<string>,
	onError: () => void,
): FSWatcher | null {
	try {
		const watcher = watch(path, listener);
		watcher.on("error", onError);
		return watcher;
	} catch {
		onError();
		return null;
	}
}
