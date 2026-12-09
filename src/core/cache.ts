import { Completion } from './types';

interface Entry {
	docKey: string;
	/** Cursor offset when the completion was produced. */
	offset: number;
	/** Last `tailLen` characters of the document before the cursor. */
	prefixTail: string;
	/** First `headLen` characters of the document after the cursor. */
	suffixHead: string;
	completion: Completion;
}

/**
 * Prefix cache with "typing as suggested" support, modeled on Copilot's
 * CompletionsCache/CurrentGhostText (see docs/RECHERCHE.md):
 *
 * - backspacing to a position that already had a suggestion shows it again;
 * - typing the first characters of a suggestion returns the rest of it,
 *   without a new request.
 *
 * Entries are keyed by document + cursor offset and validated by comparing a
 * window of text around the cursor, so edits elsewhere in a large file don't
 * need to invalidate anything explicitly.
 */
export class CompletionCache {
	private entries: Entry[] = [];

	constructor(
		private readonly maxEntries = 100,
		private readonly tailLen = 1000,
		private readonly headLen = 300,
	) { }

	store(docKey: string, offset: number, prefix: string, suffix: string, completion: Completion): void {
		this.entries = this.entries.filter(e => !(e.docKey === docKey && e.offset === offset));
		this.entries.unshift({
			docKey,
			offset,
			prefixTail: prefix.slice(-this.tailLen),
			suffixHead: suffix.slice(0, this.headLen),
			completion,
		});
		if (this.entries.length > this.maxEntries) {
			this.entries.length = this.maxEntries;
		}
	}

	/**
	 * Returns the remainder of a cached completion matching the current
	 * position, or `undefined`. `prefix`/`suffix` are the full document text
	 * before/after the cursor.
	 */
	lookup(docKey: string, offset: number, prefix: string, suffix: string): Completion | undefined {
		const suffixHead = suffix.slice(0, this.headLen);
		for (let i = 0; i < this.entries.length; i++) {
			const e = this.entries[i];
			if (e.docKey !== docKey || e.suffixHead !== suffixHead) { continue; }
			const typedLen = offset - e.offset;
			if (typedLen < 0 || typedLen >= e.completion.insertText.length) { continue; }
			const typed = e.completion.insertText.slice(0, typedLen);
			if (!prefix.endsWith(e.prefixTail + typed)) { continue; }
			// LRU: move to front.
			this.entries.splice(i, 1);
			this.entries.unshift(e);
			return {
				insertText: e.completion.insertText.slice(typedLen),
				replaceSuffixChars: e.completion.replaceSuffixChars,
			};
		}
		return undefined;
	}

	clear(): void {
		this.entries = [];
	}

	get size(): number {
		return this.entries.length;
	}
}
