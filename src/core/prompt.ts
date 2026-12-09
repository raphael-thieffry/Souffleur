import { CompletionContext } from './types';

/**
 * Chat models such as Claude are not trained on fill-in-the-middle (FIM)
 * tokens, so we describe the FIM task in plain language and mark the hole
 * with an explicit tag, the approach Sourcegraph used with Claude Instant
 * (see docs/RECHERCHE.md). XML-ish tags are what Anthropic recommends for
 * structuring prompts, and wrapping the answer in <completion> tags lets us
 * detect the end of the answer while it streams and ignore any stray prose.
 */
export const CURSOR = '<CURSOR/>';
export const OPEN_TAG = '<completion>';
export const CLOSE_TAG = '</completion>';

/**
 * Kept short and stable: Claude Code caches the system prompt, and every
 * extra token adds latency to each keystroke-triggered request.
 */
export const SYSTEM_PROMPT = `You are a code completion engine inside a code editor, like GitHub Copilot's inline suggestions. You never chat.

The user message contains the file being edited, with exactly one ${CURSOR} marker where the developer's cursor is. It may be preceded by snippets from other open files, given only as context.

Predict the code the developer is most likely to type at ${CURSOR}.

Answer format: ${OPEN_TAG}TEXT${CLOSE_TAG}, where TEXT is inserted verbatim at the cursor. Write nothing outside the tags. Do not add a newline or spaces after ${OPEN_TAG} unless they belong in the inserted text.

Rules:
- Never repeat code that is already before the cursor; never write code that already follows it.
- TEXT must join seamlessly with the text before and after the cursor: same indentation style, and reuse the closing brackets and quotes that already follow the cursor instead of writing new ones.
- <mode>line</mode>: complete the rest of the current line only, through its final punctuation (such as ; or ,); TEXT contains no newline.
- <mode>block</mode>: TEXT may span several lines to finish the current statement or block; stop at the end of that logical block.
- Prefer a short completion you are confident about over a long speculative one.
- If nothing useful can be predicted, answer ${OPEN_TAG}${CLOSE_TAG}.
- No markdown fences, no explanations.`;

function escapeCursor(text: string): string {
	return text.split(CURSOR).join('<CURSOR_/>');
}

/** Builds the per-request user message. */
export function buildUserMessage(ctx: CompletionContext): string {
	const parts: string[] = [];
	if (ctx.snippets.length > 0) {
		parts.push('<snippets>');
		for (const s of ctx.snippets) {
			parts.push(`<snippet path="${s.path}">\n${escapeCursor(s.text)}\n</snippet>`);
		}
		parts.push('</snippets>');
	}
	parts.push(`<file path="${ctx.path}" language="${ctx.languageId}">`);
	parts.push(escapeCursor(ctx.prefix) + CURSOR + escapeCursor(ctx.suffix));
	parts.push('</file>');
	parts.push(`<mode>${ctx.mode}</mode>`);
	return parts.join('\n');
}
