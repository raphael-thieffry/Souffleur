import { CLOSE_TAG, CURSOR, OPEN_TAG } from './prompt';
import {
	BLOCK_OPENER,
	currentLinePrefix,
	currentLineSuffix,
	indentWidth,
	isSubsequence,
} from './text';
import { Completion, CompletionMode } from './types';

export interface PostProcessOptions {
	prefix: string;
	suffix: string;
	mode: CompletionMode;
	maxLines: number;
	languageId: string;
}

/**
 * Pulls the answer out of the raw model output. Tolerates a missing opening
 * tag (model ignored the format), a missing or partially streamed closing tag
 * (generation interrupted), markdown fences and a leaked cursor marker.
 */
export function extractAnswer(raw: string, languageId = ''): { text: string; complete: boolean } {
	let text = raw;
	const open = text.indexOf(OPEN_TAG);
	if (open !== -1) {
		text = text.slice(open + OPEN_TAG.length);
	} else if (OPEN_TAG.startsWith(text.trimStart())) {
		// Still streaming the opening tag.
		return { text: '', complete: false };
	}
	let complete = false;
	const close = text.indexOf(CLOSE_TAG);
	if (close !== -1) {
		text = text.slice(0, close);
		complete = true;
	} else {
		const lt = text.lastIndexOf('<');
		if (lt !== -1 && CLOSE_TAG.startsWith(text.slice(lt))) {
			text = text.slice(0, lt);
		}
	}
	if (languageId !== 'markdown') {
		text = stripFences(text);
	}
	text = text.split(CURSOR).join('');
	return { text, complete };
}

function stripFences(text: string): string {
	let out = text;
	if (/^\s*```[\w+-]*[ \t]*\r?\n/.test(out)) {
		out = out.replace(/^\s*```[\w+-]*[ \t]*\r?\n/, '');
		out = out.replace(/\r?\n?```\s*$/, '');
	}
	return out;
}

/**
 * Removes text the model repeated from before the cursor: the current line,
 * or up to the last 4 lines. Only echoes with at least 3 visible characters
 * count, so short legit completions are left alone.
 */
export function stripEcho(text: string, prefix: string): string {
	const starts: number[] = [];
	let end = prefix.length;
	for (let k = 0; k < 4; k++) {
		const nl = end > 0 ? prefix.lastIndexOf('\n', end - 1) : -1;
		starts.push(nl + 1);
		if (nl === -1) { break; }
		end = nl;
	}
	// Longest tail first.
	for (const start of starts.reverse()) {
		const tail = prefix.slice(start);
		if (tail.trim().length >= 3 && text.startsWith(tail)) {
			return text.slice(tail.length);
		}
		const unindented = tail.trimStart();
		if (unindented !== tail && unindented.trim().length >= 3 && text.startsWith(unindented)) {
			return text.slice(unindented.length);
		}
	}
	return text;
}

const CLOSING_LINE = /^\s*([\])}]+[\])};,]*|end\b.*|fi|done|esac)\s*$/;

/**
 * Indentation-based truncation of a multi-line completion, in the spirit of
 * Cody's and Copilot's block trimming: keep the current block, keep the line
 * that closes it, drop whatever comes after (usually the model starting the
 * next function).
 */
export function trimToBlock(lines: string[], linePrefix: string): string[] {
	if (lines.length <= 1) { return lines; }
	const atLineStart = linePrefix.trim() === '';
	const firstLine = linePrefix + lines[0];
	const base = indentWidth(firstLine);
	// After an opener (`{`, `:`, `=>`...) the body must be indented deeper than
	// the opener line; on a blank line, statements at the same level are fine.
	const opensBlock = !atLineStart && BLOCK_OPENER.test(firstLine.trimEnd());
	const kept: string[] = [lines[0]];
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim() === '') { kept.push(line); continue; }
		const w = indentWidth(line);
		const leavesBlock = opensBlock ? w <= base : w < base;
		if (leavesBlock) {
			if (CLOSING_LINE.test(line)) { kept.push(line); }
			break;
		}
		kept.push(line);
	}
	return kept;
}

/** Drops trailing completion lines that the suffix already starts with. */
export function removeSuffixOverlap(lines: string[], suffix: string): string[] {
	const suffixLines = suffix.split('\n').map(l => l.trim()).filter(l => l !== '').slice(0, 3);
	for (let k = Math.min(lines.length, suffixLines.length); k >= 1; k--) {
		const tail = lines.slice(lines.length - k).map(l => l.trim());
		if (tail.every((l, i) => l !== '' && l === suffixLines[i])) {
			return lines.slice(0, lines.length - k);
		}
	}
	return lines;
}

function hasRunawayRepetition(lines: string[]): boolean {
	let run = 1;
	for (let i = 1; i < lines.length; i++) {
		const l = lines[i].trim();
		if (l.length >= 4 && l === lines[i - 1].trim()) {
			if (++run >= 3) { return true; }
		} else {
			run = 1;
		}
	}
	return false;
}

/**
 * Turns raw model output into a ghost-text completion, or `undefined` when
 * there is nothing worth showing.
 */
export function postProcess(raw: string, opts: PostProcessOptions): Completion | undefined {
	const { prefix, suffix, mode, maxLines, languageId } = opts;
	const linePrefix = currentLinePrefix(prefix);
	const lineSuffix = currentLineSuffix(suffix);
	const atLineStart = linePrefix.trim() === '';
	const midLine = lineSuffix.trim() !== '';

	let text = extractAnswer(raw, languageId).text.replace(/\r\n/g, '\n');

	if (atLineStart) {
		// A newline right after <completion> is formatting, not intent.
		text = text.replace(/^\n+/, '');
	}
	text = stripEcho(text, prefix);
	if (atLineStart && linePrefix.length > 0 && text.startsWith(linePrefix)) {
		// The model re-typed the indentation that is already there.
		text = text.slice(linePrefix.length);
	}

	let replaceSuffixChars = 0;
	if (mode === 'line' || midLine) {
		const nl = text.indexOf('\n');
		if (nl !== -1) { text = text.slice(0, nl); }
		text = text.trimEnd();
		if (midLine) {
			const rest = lineSuffix.trimEnd();
			const restTrimmed = rest.trim();
			if (text.endsWith(restTrimmed)) {
				// `foo(|)` + `a, b)` -> insert `a, b` before the existing `)`.
				text = text.slice(0, text.length - restTrimmed.length).trimEnd();
			} else if (isSubsequence(rest, text)) {
				// `foo(|)` + `a, b);` -> replace `)` with `a, b);`.
				replaceSuffixChars = rest.length;
			}
		}
	} else {
		let lines = text.split('\n');
		lines = trimToBlock(lines, linePrefix);
		lines = removeSuffixOverlap(lines, suffix);
		lines = lines.slice(0, maxLines);
		while (lines.length > 0 && lines[lines.length - 1].trim() === '') { lines.pop(); }
		if (hasRunawayRepetition(lines)) { return undefined; }
		text = lines.map(l => l.trimEnd()).join('\n');
	}

	if (text.trim() === '') { return undefined; }
	const trimmed = text.trim();
	if (midLine && trimmed === lineSuffix.trim()) { return undefined; }
	if (suffix.trimStart().startsWith(trimmed) && trimmed.length >= 3) { return undefined; }
	if (trimmed.length >= 10 && prefix.trimEnd().endsWith(trimmed)) { return undefined; }

	return { insertText: text, replaceSuffixChars };
}

/**
 * Called on each streamed chunk: returns true once we have enough text, so the
 * generation can be interrupted early (saves output tokens and latency).
 */
export function shouldStopEarly(partialRaw: string, mode: CompletionMode, maxLines: number, prefix: string): boolean {
	const { text, complete } = extractAnswer(partialRaw);
	if (complete) { return true; }
	if (mode === 'line') {
		const body = currentLinePrefix(prefix).trim() === '' ? text.replace(/^\n+/, '') : text;
		const nl = body.indexOf('\n');
		return nl !== -1 && /\S/.test(body.slice(0, nl));
	}
	return text.split('\n').length > maxLines + 2;
}
