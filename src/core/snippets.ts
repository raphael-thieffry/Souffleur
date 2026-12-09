import { Snippet } from './types';

/**
 * Neighboring-tab context, after Copilot's FixedWindowSizeJaccardMatcher
 * (vscode-copilot-chat, prompt/src/snippetInclusion): split each open file
 * into fixed-size line windows, score each window by Jaccard similarity of
 * its identifier set against the lines just above the cursor, and keep the
 * best window per file. GitHub reported ~5% more accepted completions from
 * neighboring tabs.
 */
export interface SnippetSource {
	path: string;
	languageId: string;
	text: string;
}

export interface SnippetOptions {
	/** Window size in lines (Copilot: 60; smaller here to save prompt tokens). */
	windowLines: number;
	maxSnippets: number;
	/** Total character budget for all snippets. */
	maxChars: number;
	minScore: number;
	/** Files larger than this are skipped (Copilot: 10 000 chars by default). */
	maxSourceChars: number;
	/** Number of most recently used files considered (Copilot: 20). */
	maxSources: number;
}

export const DEFAULT_SNIPPET_OPTIONS: SnippetOptions = {
	windowLines: 20,
	maxSnippets: 3,
	maxChars: 2000,
	// Copilot uses 0; a small floor keeps unrelated files out of the prompt.
	minScore: 0.05,
	maxSourceChars: 100_000,
	maxSources: 20,
};

// Keywords that appear everywhere and carry no signal (subset of Copilot's list).
const STOP_WORDS = new Set([
	'if', 'then', 'else', 'for', 'while', 'with', 'def', 'function', 'return', 'true', 'false', 'null', 'none',
	'undefined', 'const', 'let', 'var', 'new', 'class', 'this', 'self', 'import', 'from', 'export', 'default',
	'public', 'private', 'protected', 'static', 'void', 'int', 'string', 'number', 'boolean', 'async', 'await',
	'try', 'catch', 'finally', 'throw', 'in', 'of', 'is', 'not', 'and', 'or', 'the', 'a', 'an', 'to', 'fn', 'pub',
	'mut', 'impl', 'struct', 'type', 'interface', 'package', 'func', 'go', 'end', 'do', 'elif', 'pass',
]);

export function tokenize(text: string): Set<string> {
	const out = new Set<string>();
	for (const word of text.split(/[^A-Za-z0-9_]+/)) {
		if (word.length > 1 && !STOP_WORDS.has(word.toLowerCase())) { out.add(word); }
	}
	return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) { return 0; }
	let inter = 0;
	for (const x of a) { if (b.has(x)) { inter++; } }
	return inter / (a.size + b.size - inter);
}

// Languages that can usefully provide context to each other.
const LANGUAGE_FAMILIES: string[][] = [
	['typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'vue', 'svelte'],
	['c', 'cpp', 'cuda-cpp', 'objective-c', 'objective-cpp'],
	['html', 'css', 'scss', 'less'],
];

function sameFamily(a: string, b: string): boolean {
	if (a === b) { return true; }
	return LANGUAGE_FAMILIES.some(f => f.includes(a) && f.includes(b));
}

/**
 * Picks the windows of `sources` most similar to `reference` (the code around
 * the cursor). Sources are expected most-recently-used first.
 */
export function selectSnippets(
	reference: string,
	languageId: string,
	sources: SnippetSource[],
	options: Partial<SnippetOptions> = {},
): Snippet[] {
	const opts = { ...DEFAULT_SNIPPET_OPTIONS, ...options };
	if (opts.maxSnippets <= 0 || opts.maxChars <= 0) { return []; }
	const refTokens = tokenize(reference);
	if (refTokens.size === 0) { return []; }

	const best: Snippet[] = [];
	const candidates = sources
		.filter(s => sameFamily(s.languageId, languageId) && s.text.length > 0 && s.text.length <= opts.maxSourceChars)
		.slice(0, opts.maxSources);
	for (const source of candidates) {
		const lines = source.text.split('\n');
		const step = Math.max(1, Math.floor(opts.windowLines / 2));
		let top: Snippet | undefined;
		for (let start = 0; start < lines.length; start += step) {
			const window = lines.slice(start, start + opts.windowLines);
			const score = jaccard(refTokens, tokenize(window.join('\n')));
			if (!top || score > top.score) {
				top = { path: source.path, text: window.join('\n'), score };
			}
			if (start + opts.windowLines >= lines.length) { break; }
		}
		if (top && top.score >= opts.minScore) { best.push(top); }
	}
	best.sort((a, b) => b.score - a.score);

	const out: Snippet[] = [];
	let budget = opts.maxChars;
	for (const s of best.slice(0, opts.maxSnippets)) {
		if (budget <= 0) { break; }
		const text = s.text.length > budget ? s.text.slice(0, budget) : s.text;
		budget -= text.length;
		out.push({ ...s, text });
	}
	return out;
}
