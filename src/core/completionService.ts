import { CompletionCache } from './cache';
import type { RunOptions, RunResult } from './claudeWorker';
import { decideMode, isValidCursorPosition, MultilineSetting } from './multiline';
import { extractAnswer, postProcess, shouldStopEarly } from './postprocess';
import { buildUserMessage } from './prompt';
import { selectSnippets, SnippetSource } from './snippets';
import { currentLineSuffix, truncatePrefix, truncateSuffix } from './text';
import { Completion, CompletionContext, Logger, nullLogger } from './types';

/** What the service needs from the backend (ClaudeEngine, or a fake in tests). */
export interface CompletionBackend {
	complete(content: string, options?: RunOptions): Promise<RunResult>;
}

export interface ServiceSettings {
	debounceMs: number;
	multiline: MultilineSetting;
	maxLines: number;
	maxPrefixChars: number;
	maxSuffixChars: number;
	neighborSnippets: boolean;
	maxSnippetChars: number;
}

export interface CompletionInput {
	/** Stable document identity (URI). */
	docKey: string;
	/** Cursor offset in the document. */
	offset: number;
	languageId: string;
	/** Path shown to the model. */
	path: string;
	/** Full document text before / after the cursor. */
	docPrefix: string;
	docSuffix: string;
	/** User explicitly asked for a suggestion (shortcut or after accept). */
	explicit: boolean;
	afterAccept: boolean;
	/** Other open files, most recently used first. Called only when needed. */
	snippetSources?: () => SnippetSource[];
}

/** Abort-style cancellation, independent of the editor API. */
export interface Cancellation {
	readonly aborted: boolean;
	onAbort(listener: () => void): void;
}

export type ServiceEvent =
	| { type: 'request-start' }
	| { type: 'request-end'; result?: RunResult; completion?: Completion; error?: Error; mode: string; promptChars: number }
	| { type: 'cache-hit' }
	| { type: 'reused-inflight' };

interface InFlight {
	docKey: string;
	offset: number;
	prefixTail: string;
	suffixHead: string;
	/** Answer text streamed so far (before post-processing). */
	partial: string;
	controller: AbortController;
	stoppedEarly: boolean;
	promise: Promise<Completion | undefined>;
}

const TAIL = 1000;
const HEAD = 300;

/**
 * Editor-agnostic orchestration of one inline-completion request:
 *
 *  1. position filter (Copilot's middle-of-line rule);
 *  2. local cache / typing-as-suggested (no request);
 *  3. reuse of the in-flight request if what the user typed since is a prefix
 *     of what the model is producing (Copilot's AsyncCompletionManager);
 *  4. debounce (automatic triggers only);
 *  5. prompt with prefix/suffix (FIM) + neighboring-file snippets;
 *  6. streamed generation, interrupted as soon as the answer is complete
 *     enough (end of line in line mode, too many lines in block mode);
 *  7. post-processing, cache store.
 *
 * A request is only aborted when a newer one finds it useless, not when the
 * editor cancels the call that started it: its result still lands in the
 * cache and is often exactly what the next keystroke needs.
 */
export class CompletionService {
	readonly cache = new CompletionCache(100, TAIL, HEAD);
	private inflight?: InFlight;
	listener?: (event: ServiceEvent) => void;

	constructor(
		private readonly backend: CompletionBackend,
		private readonly settings: () => ServiceSettings,
		private readonly logger: Logger = nullLogger,
	) { }

	async provide(input: CompletionInput, cancel?: Cancellation): Promise<Completion | undefined> {
		const lineSuffix = currentLineSuffix(input.docSuffix);
		if (!input.explicit && !isValidCursorPosition(lineSuffix)) { return undefined; }

		const cached = this.cache.lookup(input.docKey, input.offset, input.docPrefix, input.docSuffix);
		if (cached) {
			this.listener?.({ type: 'cache-hit' });
			return cached;
		}

		const inflight = this.inflight;
		if (inflight) {
			if (this.isCandidate(inflight, input)) {
				this.listener?.({ type: 'reused-inflight' });
				await raceCancel(inflight.promise, cancel);
				if (cancel?.aborted) { return undefined; }
				const hit = this.cache.lookup(input.docKey, input.offset, input.docPrefix, input.docSuffix);
				if (hit || input.offset === inflight.offset) { return hit; }
			} else {
				inflight.controller.abort();
			}
		}

		const settings = this.settings();
		if (!input.explicit && settings.debounceMs > 0) {
			await raceCancel(delay(settings.debounceMs), cancel);
			if (cancel?.aborted) { return undefined; }
			// Another call may have started a request or filled the cache while
			// we waited: run the checks again, without a second debounce.
			return this.provide({ ...input, explicit: true }, cancel);
		}
		if (cancel?.aborted) { return undefined; }

		const promise = this.request(input, settings);
		return raceCancel(promise, cancel);
	}

	/** Builds the model context; exported for the benchmark. */
	static buildContext(input: CompletionInput, settings: ServiceSettings): CompletionContext {
		const prefix = truncatePrefix(input.docPrefix, settings.maxPrefixChars);
		const suffix = truncateSuffix(input.docSuffix, settings.maxSuffixChars);
		const mode = decideMode(input.docPrefix, input.docSuffix, settings.multiline, input.afterAccept);
		const snippets = settings.neighborSnippets && settings.maxSnippetChars > 0 && input.snippetSources
			? selectSnippets(snippetReference(prefix, suffix), input.languageId, input.snippetSources(), { maxChars: settings.maxSnippetChars })
			: [];
		return { languageId: input.languageId, path: input.path, prefix, suffix, snippets, mode };
	}

	dispose(): void {
		this.inflight?.controller.abort();
		this.inflight = undefined;
	}

	private request(input: CompletionInput, settings: ServiceSettings): Promise<Completion | undefined> {
		const ctx = CompletionService.buildContext(input, settings);
		const message = buildUserMessage(ctx);
		const controller = new AbortController();
		const inflight: InFlight = {
			docKey: input.docKey,
			offset: input.offset,
			prefixTail: input.docPrefix.slice(-TAIL),
			suffixHead: input.docSuffix.slice(0, HEAD),
			partial: '',
			controller,
			stoppedEarly: false,
			promise: Promise.resolve(undefined),
		};
		this.inflight = inflight;
		this.listener?.({ type: 'request-start' });
		const started = Date.now();

		inflight.promise = this.backend
			.complete(message, {
				signal: controller.signal,
				onText: raw => {
					inflight.partial = extractAnswer(raw, ctx.languageId).text;
					if (!inflight.stoppedEarly && shouldStopEarly(raw, ctx.mode, settings.maxLines, ctx.prefix)) {
						inflight.stoppedEarly = true;
						controller.abort();
					}
				},
			})
			.then(result => {
				if (result.interrupted && !inflight.stoppedEarly) {
					this.logger.debug(`request superseded after ${Date.now() - started} ms`);
					this.listener?.({ type: 'request-end', result, mode: ctx.mode, promptChars: message.length });
					return undefined;
				}
				const completion = postProcess(result.text, {
					prefix: ctx.prefix,
					suffix: ctx.suffix,
					mode: ctx.mode,
					maxLines: settings.maxLines,
					languageId: ctx.languageId,
				});
				this.logger.debug(
					`${ctx.mode} completion in ${result.totalMs} ms (ttft ${result.ttftMs ?? '?'} ms, ` +
					`${message.length} prompt chars${result.interrupted ? ', stopped early' : ''}): ` +
					JSON.stringify(completion?.insertText ?? null),
				);
				if (completion) {
					this.cache.store(input.docKey, input.offset, input.docPrefix, input.docSuffix, completion);
				}
				this.listener?.({ type: 'request-end', result, completion, mode: ctx.mode, promptChars: message.length });
				return completion;
			})
			.catch((error: Error) => {
				this.logger.warn(`completion failed: ${error.message}`);
				this.listener?.({ type: 'request-end', error, mode: ctx.mode, promptChars: message.length });
				return undefined;
			})
			.finally(() => {
				if (this.inflight === inflight) { this.inflight = undefined; }
			});
		return inflight.promise;
	}

	/** Can the in-flight request still answer the current position? */
	private isCandidate(inflight: InFlight, input: CompletionInput): boolean {
		if (inflight.docKey !== input.docKey) { return false; }
		if (inflight.suffixHead !== input.docSuffix.slice(0, HEAD)) { return false; }
		const typedLen = input.offset - inflight.offset;
		if (typedLen < 0) { return false; }
		const typed = input.docPrefix.slice(input.docPrefix.length - typedLen);
		if (!input.docPrefix.endsWith(inflight.prefixTail + typed)) { return false; }
		return inflight.partial.length >= typed.length
			? inflight.partial.startsWith(typed)
			: typed.startsWith(inflight.partial);
	}
}

/**
 * Code the snippets should resemble: the 20 lines above the cursor (as in
 * Copilot) plus the 5 lines below it, which often name the symbols in use.
 */
function snippetReference(prefix: string, suffix: string): string {
	return prefix.split('\n').slice(-20).join('\n') + suffix.split('\n').slice(0, 5).join('\n');
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

/** Resolves with the promise's value, or `undefined` as soon as `cancel` fires. */
function raceCancel<T>(promise: Promise<T>, cancel?: Cancellation): Promise<T | undefined> {
	if (!cancel) { return promise; }
	if (cancel.aborted) { return Promise.resolve(undefined); }
	return new Promise<T | undefined>(resolve => {
		cancel.onAbort(() => resolve(undefined));
		promise.then(resolve, () => resolve(undefined));
	});
}
