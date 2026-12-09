/** Small string helpers shared by the core modules. */

/** Text of the current line before the cursor. */
export function currentLinePrefix(prefix: string): string {
	return prefix.slice(prefix.lastIndexOf('\n') + 1);
}

/** Text of the current line after the cursor. */
export function currentLineSuffix(suffix: string): string {
	const nl = suffix.indexOf('\n');
	return nl === -1 ? suffix : suffix.slice(0, nl);
}

export function leadingWhitespace(line: string): string {
	return line.slice(0, line.length - line.trimStart().length);
}

/** Indentation width, counting a tab as `tabSize` columns. */
export function indentWidth(line: string, tabSize = 4): number {
	let width = 0;
	for (const ch of line) {
		if (ch === ' ') { width += 1; } else if (ch === '\t') { width += tabSize; } else { break; }
	}
	return width;
}

/** Keeps the last `maxChars` characters, dropping the partial first line. */
export function truncatePrefix(prefix: string, maxChars: number): string {
	if (prefix.length <= maxChars) { return prefix; }
	const cut = prefix.slice(prefix.length - maxChars);
	const nl = cut.indexOf('\n');
	return nl === -1 ? cut : cut.slice(nl + 1);
}

/** Keeps the first `maxChars` characters, dropping the partial last line. */
export function truncateSuffix(suffix: string, maxChars: number): string {
	if (suffix.length <= maxChars) { return suffix; }
	const cut = suffix.slice(0, maxChars);
	const nl = cut.lastIndexOf('\n');
	return nl === -1 ? cut : cut.slice(0, nl + 1);
}

/** True if every character of `needle` appears in `haystack`, in order. */
export function isSubsequence(needle: string, haystack: string): boolean {
	let i = 0;
	for (let j = 0; i < needle.length && j < haystack.length; j++) {
		if (needle[i] === haystack[j]) { i++; }
	}
	return i === needle.length;
}

/**
 * Line endings that open a block: `{`, `(`, `[`, `:` (but not `::`), `=>`,
 * `then`, `do`, `else`.
 */
export const BLOCK_OPENER = /([{([]|(?<!:):|=>|\bthen|\bdo|\belse)\s*$/;
