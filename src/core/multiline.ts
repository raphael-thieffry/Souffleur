import { BLOCK_OPENER, currentLinePrefix, currentLineSuffix } from './text';
import { CompletionMode } from './types';

export type MultilineSetting = 'auto' | 'always' | 'never';

/**
 * Copilot only suggests in the middle of a line when what follows the cursor
 * is closing punctuation (`)`, `]`, `"`, `;`...). Elsewhere a suggestion
 * would have to rewrite existing code, which ghost text can't show well.
 * Regex from vscode-copilot-chat `isValidMiddleOfTheLineFromTextAfterCursor`.
 */
export function isValidCursorPosition(lineSuffix: string): boolean {
	const rest = lineSuffix.trim();
	return rest === '' || /^\s*[)>}\]"'`]*\s*[:{;,]?\s*$/.test(rest);
}

/**
 * Single-line vs multi-line decision. Copilot uses tree-sitter
 * (`isEmptyBlockStart`) plus a small logistic model; we use the cheap
 * heuristics that cover the same cases:
 * - mid-line: always single line;
 * - blank line (e.g. after pressing Enter) or right after a block opener
 *   (`{`, `:`, `=>`...): block;
 * - right after accepting a suggestion: block (Copilot's "multiline after accept");
 * - otherwise: finish the current line.
 */
export function decideMode(prefix: string, suffix: string, setting: MultilineSetting, afterAccept = false): CompletionMode {
	if (currentLineSuffix(suffix).trim() !== '') { return 'line'; }
	if (setting === 'never') { return 'line'; }
	if (setting === 'always' || afterAccept) { return 'block'; }
	const linePrefix = currentLinePrefix(prefix);
	if (linePrefix.trim() === '') { return 'block'; }
	if (BLOCK_OPENER.test(linePrefix.trimEnd())) { return 'block'; }
	return 'line';
}
