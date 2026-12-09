import * as vscode from 'vscode';
import { CompletionService, Cancellation } from './core/completionService';
import { SnippetSource } from './core/snippets';
import { SouffleurConfig } from './config';

const SUPPORTED_SCHEMES = new Set(['file', 'untitled', 'vscode-notebook-cell', 'vscode-remote', 'vscode-vfs']);
const MAX_SNIPPET_SOURCES = 20;
/** Extra text read around the cursor beyond the prompt budget (cache checks). */
const PREFIX_MARGIN = 4000;
const SUFFIX_MARGIN = 1000;

function toCancellation(token: vscode.CancellationToken): Cancellation {
	return {
		get aborted() { return token.isCancellationRequested; },
		onAbort(listener) { token.onCancellationRequested(listener); },
	};
}

/**
 * Thin adapter between VS Code's InlineCompletionItemProvider API and the
 * editor-agnostic CompletionService.
 */
export class SouffleurInlineProvider implements vscode.InlineCompletionItemProvider, vscode.Disposable {
	/** Most recently active documents, most recent first (for neighbor snippets). */
	private mru: string[] = [];
	private afterAccept?: { docKey: string; until: number };
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly service: CompletionService,
		private readonly getConfig: () => SouffleurConfig,
		private readonly canRequest: () => boolean,
	) {
		this.disposables.push(vscode.window.onDidChangeActiveTextEditor(e => {
			if (e) { this.touch(e.document.uri.toString()); }
		}));
		if (vscode.window.activeTextEditor) { this.touch(vscode.window.activeTextEditor.document.uri.toString()); }
	}

	static isEligible(document: vscode.TextDocument, config: SouffleurConfig): boolean {
		return SUPPORTED_SCHEMES.has(document.uri.scheme)
			&& !config.disabledLanguages.includes(document.languageId)
			&& !SouffleurInlineProvider.isExcluded(document, config);
	}

	/** Files matching `souffleur.excludeFiles` (secrets...) are never sent to the model. */
	static isExcluded(document: vscode.TextDocument, config: SouffleurConfig): boolean {
		return config.excludeFiles.some(pattern => vscode.languages.match({ pattern }, document) > 0);
	}

	async provideInlineCompletionItems(
		document: vscode.TextDocument,
		position: vscode.Position,
		context: vscode.InlineCompletionContext,
		token: vscode.CancellationToken,
	): Promise<vscode.InlineCompletionItem[] | undefined> {
		const config = this.getConfig();
		if (!config.enabled || !SouffleurInlineProvider.isEligible(document, config)) { return undefined; }
		const explicit = context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;
		if (!explicit) {
			if (!config.autoTrigger || !this.canRequest()) { return undefined; }
			// The suggest widget is open: let the user pick from it first.
			if (context.selectedCompletionInfo) { return undefined; }
		}

		const docKey = document.uri.toString();
		const afterAccept = this.afterAccept !== undefined
			&& this.afterAccept.docKey === docKey
			&& Date.now() < this.afterAccept.until;
		this.afterAccept = undefined;

		// Only a window around the cursor is read: enough for the prompt budget
		// plus the cache's typing-as-suggested checks, cheap on huge files.
		const offset = document.offsetAt(position);
		const length = document.offsetAt(document.lineAt(document.lineCount - 1).range.end);
		const start = document.positionAt(Math.max(0, offset - config.maxPrefixChars - PREFIX_MARGIN));
		const end = document.positionAt(Math.min(length, offset + config.maxSuffixChars + SUFFIX_MARGIN));

		const completion = await this.service.provide({
			docKey,
			offset,
			languageId: document.languageId,
			path: vscode.workspace.asRelativePath(document.uri, false),
			docPrefix: document.getText(new vscode.Range(start, position)),
			docSuffix: document.getText(new vscode.Range(position, end)),
			explicit: explicit || afterAccept,
			afterAccept,
			snippetSources: () => this.snippetSources(document),
		}, toCancellation(token));

		if (!completion || token.isCancellationRequested) { return undefined; }
		const range = new vscode.Range(position, position.translate(0, completion.replaceSuffixChars));
		const item = new vscode.InlineCompletionItem(completion.insertText, range, {
			title: 'Souffleur: suggestion acceptée',
			command: 'souffleur.didAccept',
			arguments: [docKey],
		});
		return [item];
	}

	/** Runs after a full accept (Tab): ask for the continuation right away. */
	async onAccepted(docKey: string): Promise<void> {
		const config = this.getConfig();
		if (!config.enabled || !config.chainAfterAccept) { return; }
		this.afterAccept = { docKey, until: Date.now() + 2000 };
		await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
	}

	dispose(): void {
		for (const d of this.disposables) { d.dispose(); }
	}

	private touch(uri: string): void {
		this.mru = [uri, ...this.mru.filter(u => u !== uri)].slice(0, 50);
	}

	private snippetSources(current: vscode.TextDocument): SnippetSource[] {
		const rank = (d: vscode.TextDocument) => {
			const i = this.mru.indexOf(d.uri.toString());
			return i === -1 ? Number.MAX_SAFE_INTEGER : i;
		};
		const config = this.getConfig();
		return vscode.workspace.textDocuments
			.filter(d => d !== current && !d.isClosed && SUPPORTED_SCHEMES.has(d.uri.scheme)
				&& !SouffleurInlineProvider.isExcluded(d, config))
			.sort((a, b) => rank(a) - rank(b))
			.slice(0, MAX_SNIPPET_SOURCES)
			.map(d => ({ path: vscode.workspace.asRelativePath(d.uri, false), languageId: d.languageId, text: d.getText() }));
	}
}
