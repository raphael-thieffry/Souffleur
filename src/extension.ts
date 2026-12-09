import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { ENGINE_SETTINGS, readConfig, SouffleurConfig } from './config';
import { CompletionService } from './core/completionService';
import { ClaudeEngine } from './core/engine';
import { SYSTEM_PROMPT } from './core/prompt';
import { resolveClaudeBinary } from './core/resolveBinary';
import { Logger } from './core/types';
import { SouffleurInlineProvider } from './provider';
import { Stats, StatusBar } from './statusBar';

/** Returned by activate(); used by the integration tests. */
export interface SouffleurApi {
	service: CompletionService;
	provider: SouffleurInlineProvider;
	getEngine(): ClaudeEngine | undefined;
	getStats(): Stats;
}

export function activate(context: vscode.ExtensionContext): SouffleurApi {
	const log = vscode.window.createOutputChannel('Souffleur', { log: true });
	const logger: Logger = log;
	context.subscriptions.push(log);

	// Empty working directory for the claude processes: nothing to discover
	// there (no CLAUDE.md, no project settings), and Claude Code only records
	// this one path in ~/.claude.json.
	const workDir = context.globalStorageUri.fsPath;
	fs.mkdirSync(workDir, { recursive: true });

	let config: SouffleurConfig = readConfig();
	let engine: ClaudeEngine | undefined;
	let binaryMissing = false;
	let loading = 0;
	const stats: Stats = { requests: 0, cacheHits: 0, reusedInflight: 0, errors: 0 };
	const statusBar = new StatusBar();
	context.subscriptions.push(statusBar);

	const refresh = () => statusBar.update({
		enabled: config.enabled,
		autoTrigger: config.autoTrigger,
		model: config.model,
		loading: loading > 0,
		binaryMissing,
		engineState: engine?.state ?? { kind: 'stopped' },
		runningProcesses: engine?.runningProcesses ?? 0,
		rateLimit: engine?.rateLimit,
		stats,
	});

	const createEngine = () => {
		engine?.dispose();
		engine = undefined;
		const binary = resolveClaudeBinary(config.claudePath);
		binaryMissing = binary === undefined;
		if (!binary) {
			logger.error(`claude binary not found (souffleur.claudePath="${config.claudePath}")`);
			void vscode.window.showWarningMessage(
				'Souffleur : binaire `claude` introuvable. Installez Claude Code ou renseignez `souffleur.claudePath`.',
				'Ouvrir les réglages',
			).then(choice => {
				if (choice) { void vscode.commands.executeCommand('workbench.action.openSettings', 'souffleur.claudePath'); }
			});
			refresh();
			return;
		}
		logger.info(`using ${binary}, model ${config.model}, effort ${config.effort}`);
		engine = new ClaudeEngine({
			binary,
			model: config.model,
			effort: config.effort,
			systemPrompt: SYSTEM_PROMPT,
			cwd: workDir,
			extraArgs: config.extraArgs,
			logger,
			poolSize: config.poolSize,
			warmup: config.warmup,
			idleShutdownMs: config.idleShutdownMinutes * 60_000,
		});
		engine.onStateChange = refresh;
		refresh();
	};
	createEngine();
	context.subscriptions.push({ dispose: () => engine?.dispose() });

	const service = new CompletionService(
		{
			complete: (content, options) => engine
				? engine.complete(content, options)
				: Promise.reject(new Error('claude binary not found')),
		},
		() => config,
		logger,
	);
	context.subscriptions.push({ dispose: () => service.dispose() });
	service.listener = event => {
		switch (event.type) {
			case 'request-start':
				loading++;
				stats.requests++;
				break;
			case 'request-end':
				loading = Math.max(0, loading - 1);
				if (event.error) {
					stats.errors++;
					stats.lastError = event.error.message;
				} else if (event.result && (!event.result.interrupted || event.completion)) {
					stats.lastTotalMs = event.result?.totalMs;
					stats.lastTtftMs = event.result?.ttftMs;
				}
				break;
			case 'cache-hit':
				stats.cacheHits++;
				break;
			case 'reused-inflight':
				stats.reusedInflight++;
				break;
		}
		refresh();
	};

	const canRequest = () => {
		if (!engine || engine.blocked) { return false; }
		const rl = engine.rateLimit;
		// Subscription limit reached: stay quiet until it resets.
		return !(rl && rl.status === 'rejected' && rl.resetsAt !== undefined && Date.now() < rl.resetsAt * 1000);
	};
	const provider = new SouffleurInlineProvider(service, () => config, canRequest);
	context.subscriptions.push(provider);
	context.subscriptions.push(vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, provider));

	// Start claude as soon as the user edits an eligible file, so the spawn
	// overlaps with the debounce instead of delaying the first suggestion.
	context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => {
		if (config.enabled && engine && e.contentChanges.length > 0
			&& e.document === vscode.window.activeTextEditor?.document
			&& SouffleurInlineProvider.isEligible(e.document, config)) {
			engine.prewarm();
		}
	}));

	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
		if (!e.affectsConfiguration('souffleur')) { return; }
		config = readConfig();
		if (ENGINE_SETTINGS.some(key => e.affectsConfiguration(key))) {
			service.cache.clear();
			createEngine();
		}
		refresh();
	}));

	const setSetting = (key: string, value: unknown) =>
		vscode.workspace.getConfiguration('souffleur').update(key, value, vscode.ConfigurationTarget.Global);

	context.subscriptions.push(
		vscode.commands.registerCommand('souffleur.trigger', () =>
			vscode.commands.executeCommand('editor.action.inlineSuggest.trigger')),
		vscode.commands.registerCommand('souffleur.toggleAuto', () => setSetting('autoTrigger', !config.autoTrigger)),
		vscode.commands.registerCommand('souffleur.toggleEnabled', () => setSetting('enabled', !config.enabled)),
		vscode.commands.registerCommand('souffleur.restart', () => {
			service.cache.clear();
			if (engine) { engine.restart(); } else { createEngine(); }
			refresh();
		}),
		vscode.commands.registerCommand('souffleur.showLog', () => log.show()),
		vscode.commands.registerCommand('souffleur.didAccept', (docKey: string) => provider.onAccepted(docKey)),
		vscode.commands.registerCommand('souffleur.menu', async () => {
			const items: Array<vscode.QuickPickItem & { command: string }> = [
				{ label: '$(sparkle) Proposer une suggestion maintenant', description: 'Alt+\\', command: 'souffleur.trigger' },
				{
					label: config.autoTrigger ? '$(debug-pause) Mettre en pause le déclenchement automatique' : '$(play) Reprendre le déclenchement automatique',
					command: 'souffleur.toggleAuto',
				},
				{ label: config.enabled ? '$(circle-slash) Désactiver Souffleur' : '$(check) Activer Souffleur', command: 'souffleur.toggleEnabled' },
				{ label: '$(debug-restart) Redémarrer le processus claude', command: 'souffleur.restart' },
				{ label: '$(output) Afficher les logs', command: 'souffleur.showLog' },
				{ label: '$(gear) Réglages', command: 'workbench.action.openSettings' },
			];
			const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Souffleur' });
			if (!pick) { return; }
			if (pick.command === 'workbench.action.openSettings') {
				await vscode.commands.executeCommand(pick.command, '@ext:local.souffleur');
			} else {
				await vscode.commands.executeCommand(pick.command);
			}
		}),
	);

	refresh();
	return { service, provider, getEngine: () => engine, getStats: () => stats };
}

export function deactivate(): void {
	// Everything is disposed through context.subscriptions.
}
