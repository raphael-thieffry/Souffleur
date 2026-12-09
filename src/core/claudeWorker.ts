import { ChildProcess, spawn } from 'node:child_process';
import { Logger, nullLogger } from './types';

/**
 * One long-lived `claude -p` process driven through its stream-json protocol
 * (the same protocol the Agent SDK uses).
 *
 * Why a persistent process: spawning `claude -p` per request costs ~2.7 s
 * (runtime startup, config loading, TLS handshake); a warm process answers in
 * ~0.8-1.2 s, which is the API time-to-first-token plus ~50 ms of CLI overhead.
 *
 * Protocol, as observed with Claude Code 2.1.x (see docs/ARCHITECTURE.md):
 * - stdin, one JSON object per line:
 *     {"type":"user","message":{"role":"user","content":"..."}}
 *     {"type":"control_request","request_id":"..","request":{"subtype":"interrupt"}}
 * - stdout: `system`/`init`, `stream_event` (raw API deltas, thanks to
 *   --include-partial-messages), `assistant`, `rate_limit_event`, and one
 *   `result` per user message.
 * - The user message `/clear` resets the conversation locally (no API call),
 *   so every completion starts from an empty context.
 *
 * Turns are written one at a time; the next one is written once the previous
 * `result` has arrived.
 */

export interface WorkerOptions {
	binary: string;
	model: string;
	effort: string;
	systemPrompt: string;
	cwd: string;
	extraArgs?: string[];
	env?: NodeJS.ProcessEnv;
	logger?: Logger;
	/** A turn that produces no `result` after this long restarts the process. */
	requestTimeoutMs?: number;
	/** An interrupted turn that hasn't ended after this long restarts the process. */
	interruptGraceMs?: number;
}

export interface Usage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
}

export interface RunResult {
	text: string;
	interrupted: boolean;
	/** Milliseconds from writing the prompt to the first text token. */
	ttftMs?: number;
	totalMs: number;
	usage?: Usage;
}

export interface RunOptions {
	signal?: AbortSignal;
	/** Called with the accumulated text after each streamed token. */
	onText?: (text: string) => void;
}

export interface RateLimitInfo {
	status: string;
	type?: string;
	resetsAt?: number;
	fiveHourUtilization?: number;
	sevenDayUtilization?: number;
}

export type ClaudeErrorKind = 'spawn' | 'exit' | 'timeout' | 'auth' | 'rateLimit' | 'api';

export class ClaudeError extends Error {
	constructor(message: string, readonly kind: ClaudeErrorKind) {
		super(message);
		this.name = 'ClaudeError';
	}
}

type TurnKind = 'prompt' | 'warmup' | 'clear';

interface Turn {
	kind: TurnKind;
	content: string;
	text: string;
	interrupted: boolean;
	sentAt?: number;
	firstTextAt?: number;
	timer?: NodeJS.Timeout;
	onText?: (text: string) => void;
	resolve(result: RunResult): void;
	reject(error: Error): void;
}

export function buildArgs(opts: Pick<WorkerOptions, 'model' | 'effort' | 'systemPrompt' | 'extraArgs'>): string[] {
	return [
		'-p',
		'--model', opts.model,
		// Haiku 5.5 thinks adaptively by default; --effort low is the only
		// switch that reliably disables it (MAX_THINKING_TOKENS=0 does not).
		'--effort', opts.effort,
		// No tools: a completion is a single text answer, and tool
		// definitions would only add prompt tokens.
		'--tools', '',
		'--system-prompt', opts.systemPrompt,
		// Ignore user/project settings (hooks would run on every keystroke).
		'--setting-sources', '',
		'--strict-mcp-config',
		'--no-session-persistence',
		'--input-format', 'stream-json',
		'--output-format', 'stream-json',
		'--verbose',
		'--include-partial-messages',
		...(opts.extraArgs ?? []),
	];
}

export function parseRateLimit(info: any): RateLimitInfo {
	return {
		status: String(info?.status ?? 'unknown'),
		type: info?.rateLimitType,
		resetsAt: typeof info?.resetsAt === 'number' ? info.resetsAt : undefined,
		fiveHourUtilization: info?.unifiedWindows?.five_hour?.utilization,
		sevenDayUtilization: info?.unifiedWindows?.seven_day?.utilization,
	};
}

function parseUsage(usage: any): Usage | undefined {
	if (!usage) { return undefined; }
	return {
		inputTokens: usage.input_tokens ?? 0,
		outputTokens: usage.output_tokens ?? 0,
		cacheReadTokens: usage.cache_read_input_tokens ?? 0,
		cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
	};
}

function classifyError(text: string): ClaudeErrorKind {
	if (/rate.?limit|usage limit|limit reached|429/i.test(text)) { return 'rateLimit'; }
	if (/login|log in|auth|api key|oauth|401|403|token.*expired/i.test(text)) { return 'auth'; }
	return 'api';
}

const noop = () => { /* noop */ };

/**
 * VS Code started from a Claude Code terminal inherits that session's
 * variables (CLAUDECODE, CLAUDE_CODE_SESSION_ID, messaging socket, effort...).
 * Our processes are not child sessions of it, so those are removed.
 */
const PARENT_SESSION_VARS = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN|ENTRYPOINT|EXECPATH|SSE_PORT))$/;

export function withoutParentSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (!PARENT_SESSION_VARS.test(key)) { out[key] = value; }
	}
	return out;
}

export class ClaudeWorker {
	private proc?: ChildProcess;
	private queue: Turn[] = [];
	private current?: Turn;
	private stdoutBuf = '';
	private stderrTail = '';
	private controlSeq = 0;
	private readonly logger: Logger;

	/** Last time a prompt was submitted (ms epoch). */
	lastUsedAt = 0;
	onRateLimit?: (info: RateLimitInfo) => void;
	/** Unexpected process exit (crash, kill, missing binary). */
	onCrash?: (error: ClaudeError) => void;

	constructor(private readonly opts: WorkerOptions) {
		this.logger = opts.logger ?? nullLogger;
	}

	get running(): boolean {
		return this.proc !== undefined;
	}

	/** True while a prompt (not housekeeping) is queued or in flight. */
	get busy(): boolean {
		return this.current?.kind === 'prompt' || this.queue.some(t => t.kind === 'prompt');
	}

	get pid(): number | undefined {
		return this.proc?.pid;
	}

	start(): void {
		if (this.proc) { return; }
		const env: NodeJS.ProcessEnv = {
			...withoutParentSession(process.env),
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
			CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
			...this.opts.env,
		};
		this.logger.debug(`spawning ${this.opts.binary} (model=${this.opts.model}, cwd=${this.opts.cwd})`);
		this.stdoutBuf = '';
		this.stderrTail = '';
		let proc: ChildProcess;
		try {
			proc = spawn(this.opts.binary, buildArgs(this.opts), {
				cwd: this.opts.cwd,
				env,
				stdio: ['pipe', 'pipe', 'pipe'],
				windowsHide: true,
			});
		} catch (err) {
			const error = new ClaudeError(`cannot start ${this.opts.binary}: ${(err as Error).message}`, 'spawn');
			this.onCrash?.(error);
			throw error;
		}
		this.proc = proc;
		proc.stdout!.setEncoding('utf8');
		proc.stdout!.on('data', (chunk: string) => this.onStdout(chunk));
		proc.stderr!.setEncoding('utf8');
		proc.stderr!.on('data', (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-4000); });
		proc.stdin!.on('error', noop); // EPIPE if the process died; handled by 'exit'.
		proc.on('error', err => this.onGone(proc, new ClaudeError(`cannot run ${this.opts.binary}: ${err.message}`, 'spawn'), true));
		proc.on('exit', (code, signal) => {
			const tail = this.stderrTail.trim().split('\n').slice(-5).join('\n');
			this.onGone(proc, new ClaudeError(`claude exited (code ${code}, signal ${signal})${tail ? `: ${tail}` : ''}`, 'exit'), true);
		});
	}

	/** Sends a prompt; resolves with the full (or interrupted) answer. */
	run(content: string, opts: RunOptions = {}): Promise<RunResult> {
		this.lastUsedAt = Date.now();
		// A warm-up in flight would delay the real request by a full round trip.
		if (this.current?.kind === 'warmup') { this.interrupt(this.current); }
		return this.enqueue('prompt', content, opts);
	}

	/**
	 * Tiny request that opens the HTTPS connection and primes the prompt cache,
	 * so the first real completion doesn't pay for it.
	 */
	warmup(): Promise<RunResult> {
		return this.enqueue('warmup', 'Reply with just: OK', {});
	}

	stop(): void {
		const proc = this.proc;
		if (!proc) { return; }
		this.onGone(proc, new ClaudeError('claude process stopped', 'exit'), false);
		try { proc.stdin?.end(); } catch { /* already closed */ }
		const killTimer = setTimeout(() => { if (proc.exitCode === null) { proc.kill(); } }, 1500);
		killTimer.unref?.();
	}

	private enqueue(kind: TurnKind, content: string, opts: RunOptions): Promise<RunResult> {
		return new Promise<RunResult>((resolve, reject) => {
			const turn: Turn = { kind, content, text: '', interrupted: false, onText: opts.onText, resolve, reject };
			if (opts.signal) {
				if (opts.signal.aborted) {
					resolve({ text: '', interrupted: true, totalMs: 0 });
					return;
				}
				opts.signal.addEventListener('abort', () => this.interrupt(turn), { once: true });
			}
			try {
				this.start();
			} catch (err) {
				reject(err);
				return;
			}
			this.queue.push(turn);
			this.pump();
		});
	}

	private interrupt(turn: Turn): void {
		const queued = this.queue.indexOf(turn);
		if (queued !== -1) {
			this.queue.splice(queued, 1);
			turn.resolve({ text: '', interrupted: true, totalMs: 0 });
			return;
		}
		if (this.current === turn && !turn.interrupted) {
			turn.interrupted = true;
			this.write({ type: 'control_request', request_id: `souffleur_${++this.controlSeq}`, request: { subtype: 'interrupt' } });
			// A healthy process answers an interrupt in ~10 ms. If it doesn't,
			// it is stuck and would block every request queued behind it.
			clearTimeout(turn.timer);
			turn.timer = setTimeout(() => {
				if (this.current === turn) { this.replaceStuckProcess('claude ignored an interrupt'); }
			}, this.opts.interruptGraceMs ?? 3000);
		}
	}

	private pump(): void {
		if (this.current || this.queue.length === 0 || !this.proc) { return; }
		const turn = this.queue.shift()!;
		this.current = turn;
		turn.sentAt = Date.now();
		turn.timer = setTimeout(() => this.onTimeout(turn), this.opts.requestTimeoutMs ?? 20_000);
		this.write({ type: 'user', message: { role: 'user', content: turn.content } });
	}

	private write(message: unknown): void {
		try {
			this.proc?.stdin?.write(JSON.stringify(message) + '\n');
		} catch (err) {
			this.logger.warn(`write to claude failed: ${(err as Error).message}`);
		}
	}

	private onTimeout(turn: Turn): void {
		if (this.current !== turn) { return; }
		this.replaceStuckProcess(`no answer from claude after ${this.opts.requestTimeoutMs ?? 20_000} ms`);
	}

	/**
	 * Kills a process that stopped responding and replays the queued prompts
	 * on a fresh one. The current turn ends: with its partial text if it had
	 * been interrupted (its result is no longer wanted), with an error otherwise.
	 */
	private replaceStuckProcess(reason: string): void {
		const proc = this.proc;
		if (!proc) { return; }
		this.logger.warn(`${reason}, restarting it`);
		const turn = this.current;
		this.current = undefined;
		if (turn) {
			clearTimeout(turn.timer);
			if (turn.interrupted) {
				turn.resolve({ text: turn.text, interrupted: true, totalMs: Date.now() - (turn.sentAt ?? Date.now()) });
			} else {
				turn.reject(new ClaudeError(reason, 'timeout'));
			}
		}
		// Housekeeping is moot in a fresh process.
		this.queue = this.queue.filter(t => t.kind === 'prompt');
		this.proc = undefined; // detach: its 'exit' event is ignored
		proc.kill('SIGKILL');
		if (this.queue.length > 0) {
			try {
				this.start();
			} catch (err) {
				for (const t of this.queue.splice(0)) { t.reject(err as Error); }
				return;
			}
			this.pump();
		}
	}

	private onStdout(chunk: string): void {
		this.stdoutBuf += chunk;
		let nl: number;
		while ((nl = this.stdoutBuf.indexOf('\n')) !== -1) {
			const line = this.stdoutBuf.slice(0, nl).trim();
			this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
			if (!line) { continue; }
			let msg: any;
			try {
				msg = JSON.parse(line);
			} catch {
				this.logger.debug(`non-JSON output from claude: ${line.slice(0, 200)}`);
				continue;
			}
			this.onMessage(msg);
		}
	}

	private onMessage(msg: any): void {
		const turn = this.current;
		switch (msg?.type) {
			case 'stream_event': {
				const ev = msg.event;
				if (turn && ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
					turn.firstTextAt ??= Date.now();
					turn.text += ev.delta.text;
					if (!turn.interrupted) { turn.onText?.(turn.text); }
				}
				return;
			}
			case 'assistant': {
				// Fallback if partial messages were not streamed.
				if (turn && turn.text === '' && Array.isArray(msg.message?.content)) {
					turn.text = msg.message.content
						.filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
						.map((b: any) => b.text)
						.join('');
				}
				return;
			}
			case 'rate_limit_event':
				this.onRateLimit?.(parseRateLimit(msg.rate_limit_info));
				return;
			case 'result':
				this.onResult(msg);
				return;
			default:
				return; // system/init, status, control_response, user echoes...
		}
	}

	private onResult(msg: any): void {
		const turn = this.current;
		if (!turn) { return; }
		this.current = undefined;
		clearTimeout(turn.timer);
		const resultText = typeof msg.result === 'string' ? msg.result : '';
		if (msg.is_error && !turn.interrupted) {
			const detail = resultText || String(msg.subtype ?? 'unknown error');
			turn.reject(new ClaudeError(detail, classifyError(detail)));
		} else {
			turn.resolve({
				text: turn.text || (turn.interrupted ? '' : resultText),
				interrupted: turn.interrupted,
				ttftMs: turn.firstTextAt !== undefined && turn.sentAt !== undefined ? turn.firstTextAt - turn.sentAt : undefined,
				totalMs: Date.now() - (turn.sentAt ?? Date.now()),
				usage: parseUsage(msg.usage),
			});
		}
		if (turn.kind !== 'clear') {
			// Reset the conversation before anything else is sent.
			this.queue.unshift({ kind: 'clear', content: '/clear', text: '', interrupted: false, resolve: noop, reject: noop });
		}
		this.pump();
	}

	private onGone(proc: ChildProcess, error: ClaudeError, unexpected: boolean): void {
		if (this.proc !== proc) { return; }
		this.proc = undefined;
		const pending = [...(this.current ? [this.current] : []), ...this.queue];
		this.current = undefined;
		this.queue = [];
		for (const turn of pending) {
			clearTimeout(turn.timer);
			turn.reject(error);
		}
		if (unexpected) {
			this.logger.warn(error.message);
			this.onCrash?.(error);
		}
	}
}
