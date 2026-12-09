import * as vscode from 'vscode';
import { RateLimitInfo } from './core/claudeWorker';
import { EngineState } from './core/engine';

export interface Stats {
	requests: number;
	cacheHits: number;
	reusedInflight: number;
	errors: number;
	lastTotalMs?: number;
	lastTtftMs?: number;
	lastError?: string;
}

export interface StatusSnapshot {
	enabled: boolean;
	autoTrigger: boolean;
	model: string;
	loading: boolean;
	binaryMissing: boolean;
	engineState: EngineState;
	runningProcesses: number;
	rateLimit?: RateLimitInfo;
	stats: Stats;
}

function pct(x: number | undefined): string {
	return x === undefined ? '?' : `${Math.round(x * 100)} %`;
}

export class StatusBar implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);

	constructor() {
		this.item.command = 'souffleur.menu';
		this.item.name = 'Souffleur';
		this.item.show();
	}

	update(s: StatusSnapshot): void {
		let icon = '$(sparkle)';
		let state = 'prêt';
		this.item.backgroundColor = undefined;
		if (!s.enabled) {
			icon = '$(circle-slash)';
			state = 'désactivé';
		} else if (s.binaryMissing) {
			icon = '$(warning)';
			state = 'binaire `claude` introuvable';
			this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else if (s.engineState.kind === 'error' && Date.now() < s.engineState.until) {
			icon = '$(warning)';
			state = `erreur : ${s.engineState.error.message}`;
			this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else if (s.loading) {
			icon = '$(loading~spin)';
			state = 'requête en cours';
		} else if (!s.autoTrigger) {
			icon = '$(debug-pause)';
			state = 'automatique en pause (Alt+\\ pour demander)';
		}
		this.item.text = `${icon} Souffleur`;

		const st = s.stats;
		const md = new vscode.MarkdownString(undefined, true);
		md.appendMarkdown(`**Souffleur** — ${state}\n\n`);
		md.appendMarkdown(`- Modèle : \`${s.model}\` · processus actifs : ${s.runningProcesses}\n`);
		if (st.lastTotalMs !== undefined) {
			md.appendMarkdown(`- Dernière requête : ${st.lastTotalMs} ms (premier token : ${st.lastTtftMs ?? '?'} ms)\n`);
		}
		md.appendMarkdown(`- Requêtes : ${st.requests} · cache : ${st.cacheHits} · réutilisées en vol : ${st.reusedInflight} · erreurs : ${st.errors}\n`);
		if (s.rateLimit) {
			md.appendMarkdown(`- Quota abonnement : 5 h ${pct(s.rateLimit.fiveHourUtilization)} · 7 j ${pct(s.rateLimit.sevenDayUtilization)} (${s.rateLimit.status})\n`);
		}
		if (st.lastError) {
			md.appendMarkdown(`- Dernière erreur : ${st.lastError}\n`);
		}
		md.appendMarkdown('\nCliquer pour le menu.');
		this.item.tooltip = md;
	}

	dispose(): void {
		this.item.dispose();
	}
}
