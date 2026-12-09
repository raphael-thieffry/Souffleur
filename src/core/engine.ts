import { ClaudeError, ClaudeWorker, RateLimitInfo, RunOptions, RunResult, WorkerOptions } from './claudeWorker';
import { Logger, nullLogger } from './types';

export interface EngineOptions extends WorkerOptions {
	poolSize: number;
	/** Send a warm-up request when a process starts. */
	warmup: boolean;
	/** Stop the processes after this long without requests (0 = never). */
	idleShutdownMs: number;
}

export type EngineState =
	| { kind: 'stopped' }
	| { kind: 'ready' }
	| { kind: 'error'; error: ClaudeError; until: number };

/**
 * Small pool of warm `claude` processes. With the default size of 1, a new
 * request simply waits for the previous one to be interrupted (~10 ms) and
 * the conversation to be cleared (~30 ms).
 */
export class ClaudeEngine {
	private workers: ClaudeWorker[] = [];
	private reserved = new Set<ClaudeWorker>();
	private waiters: Array<() => void> = [];
	private idleTimer?: NodeJS.Timeout;
	private crashes: number[] = [];
	private readonly logger: Logger;

	state: EngineState = { kind: 'stopped' };
	rateLimit?: RateLimitInfo;
	onStateChange?: () => void;

	constructor(private readonly opts: EngineOptions) {
		this.logger = opts.logger ?? nullLogger;
	}

	/** True when requests should not be sent (repeated crashes, auth error...). */
	get blocked(): boolean {
		return this.state.kind === 'error' && Date.now() < this.state.until;
	}

	get runningProcesses(): number {
		return this.workers.filter(w => w.running).length;
	}

	/**
	 * Starts the processes ahead of the first request (on the first keystroke)
	 * and sends the warm-up request. Cheap if already running.
	 */
	prewarm(): void {
		this.startWorkers(this.opts.warmup);
	}

	private startWorkers(warmup: boolean): void {
		this.armIdleTimer();
		if (this.blocked) { return; }
		while (this.workers.length < this.opts.poolSize) {
			this.workers.push(this.createWorker());
		}
		for (const worker of this.workers) {
			if (worker.running) { continue; }
			try {
				worker.start();
			} catch {
				continue;
			}
			if (warmup) {
				worker.warmup().then(
					r => this.logger.debug(`warm-up done in ${r.totalMs} ms`),
					(err: Error) => this.logger.debug(`warm-up failed: ${err.message}`),
				);
			}
		}
		if (this.state.kind !== 'ready') { this.setState({ kind: 'ready' }); }
	}

	async complete(content: string, options: RunOptions = {}): Promise<RunResult> {
		if (this.blocked && this.state.kind === 'error') { throw this.state.error; }
		// No warm-up here: it would only be interrupted by this very request.
		this.startWorkers(false);
		const worker = await this.acquire(options.signal);
		if (!worker) { return { text: '', interrupted: true, totalMs: 0 }; }
		try {
			const result = await worker.run(content, options);
			if (this.state.kind !== 'ready') { this.setState({ kind: 'ready' }); }
			return result;
		} catch (err) {
			if (err instanceof ClaudeError && (err.kind === 'auth' || err.kind === 'rateLimit')) {
				// Don't hammer the API (or the user's quota) with doomed requests.
				this.setState({ kind: 'error', error: err, until: Date.now() + 60_000 });
			}
			throw err;
		} finally {
			this.reserved.delete(worker);
			// Wake every waiter; each one re-checks for a free worker.
			for (const wake of this.waiters.splice(0)) { wake(); }
		}
	}

	/** Stops every process; they restart lazily on the next request. */
	stop(): void {
		clearTimeout(this.idleTimer);
		for (const worker of this.workers) { worker.stop(); }
		this.setState({ kind: 'stopped' });
	}

	/** Clears the error state and restarts the processes. */
	restart(): void {
		this.stop();
		this.crashes = [];
		this.workers = [];
		this.prewarm();
	}

	dispose(): void {
		this.stop();
		this.workers = [];
		for (const resolve of this.waiters.splice(0)) { resolve(); }
	}

	private createWorker(): ClaudeWorker {
		const worker = new ClaudeWorker(this.opts);
		worker.onRateLimit = info => {
			this.rateLimit = info;
			this.onStateChange?.();
		};
		worker.onCrash = error => this.onCrash(error);
		return worker;
	}

	private onCrash(error: ClaudeError): void {
		const now = Date.now();
		this.crashes = this.crashes.filter(t => now - t < 60_000);
		this.crashes.push(now);
		if (error.kind === 'spawn' || this.crashes.length >= 3) {
			// Missing binary or crash loop: back off for 30 s.
			this.setState({ kind: 'error', error, until: now + 30_000 });
		} else {
			this.onStateChange?.();
		}
	}

	private async acquire(signal?: AbortSignal): Promise<ClaudeWorker | undefined> {
		for (;;) {
			if (signal?.aborted) { return undefined; }
			const free = this.workers.find(w => !this.reserved.has(w) && !w.busy && w.running)
				?? this.workers.find(w => !this.reserved.has(w) && !w.busy);
			if (free) {
				this.reserved.add(free);
				return free;
			}
			await new Promise<void>(resolve => {
				this.waiters.push(resolve);
				signal?.addEventListener('abort', () => resolve(), { once: true });
			});
		}
	}

	private armIdleTimer(): void {
		clearTimeout(this.idleTimer);
		if (this.opts.idleShutdownMs <= 0) { return; }
		this.idleTimer = setTimeout(() => {
			if (this.reserved.size > 0) { this.armIdleTimer(); return; }
			this.logger.info('idle: stopping claude processes');
			this.stop();
		}, this.opts.idleShutdownMs);
		this.idleTimer.unref?.();
	}

	private setState(state: EngineState): void {
		this.state = state;
		this.onStateChange?.();
	}
}
