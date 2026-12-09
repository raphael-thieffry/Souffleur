/**
 * Shared types for the editor-agnostic core. Nothing in `src/core` imports
 * `vscode`, so the whole pipeline can be unit-tested and benchmarked in Node.
 */

/** `line` finishes the current line; `block` may span several lines. */
export type CompletionMode = 'line' | 'block';

/** A piece of another open file that looks similar to the code near the cursor. */
export interface Snippet {
	path: string;
	text: string;
	score: number;
}

/** Everything the prompt needs, already truncated to budget. */
export interface CompletionContext {
	languageId: string;
	/** Workspace-relative path, shown to the model as a hint (Copilot's "path marker"). */
	path: string;
	/** Text before the cursor (truncated on a line boundary). */
	prefix: string;
	/** Text after the cursor (truncated on a line boundary). */
	suffix: string;
	snippets: Snippet[];
	mode: CompletionMode;
}

/** A completion ready to be shown as ghost text. */
export interface Completion {
	/** Text inserted at the cursor. */
	insertText: string;
	/**
	 * Number of characters after the cursor (on the current line) that the
	 * completion replaces. Non-zero when the model rewrote the closing
	 * characters already present, e.g. `foo(|)` -> `a, b);`.
	 */
	replaceSuffixChars: number;
}

export interface Logger {
	trace(message: string): void;
	debug(message: string): void;
	info(message: string): void;
	warn(message: string): void;
	error(message: string): void;
}

export const nullLogger: Logger = {
	trace() { /* noop */ },
	debug() { /* noop */ },
	info() { /* noop */ },
	warn() { /* noop */ },
	error() { /* noop */ },
};
