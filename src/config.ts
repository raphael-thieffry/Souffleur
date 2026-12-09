import * as vscode from 'vscode';
import { ServiceSettings } from './core/completionService';
import { MultilineSetting } from './core/multiline';

export interface SouffleurConfig extends ServiceSettings {
	enabled: boolean;
	autoTrigger: boolean;
	model: string;
	effort: string;
	claudePath: string;
	chainAfterAccept: boolean;
	poolSize: number;
	warmup: boolean;
	idleShutdownMinutes: number;
	disabledLanguages: string[];
	excludeFiles: string[];
	extraArgs: string[];
}

export function readConfig(): SouffleurConfig {
	const c = vscode.workspace.getConfiguration('souffleur');
	return {
		enabled: c.get('enabled', true),
		autoTrigger: c.get('autoTrigger', true),
		model: c.get('model', 'haiku'),
		effort: c.get('effort', 'low'),
		claudePath: c.get('claudePath', ''),
		debounceMs: c.get('debounceMs', 250),
		multiline: c.get<MultilineSetting>('multiline', 'auto'),
		maxLines: c.get('maxLines', 12),
		maxPrefixChars: c.get('maxPrefixChars', 6000),
		maxSuffixChars: c.get('maxSuffixChars', 1500),
		neighborSnippets: c.get('neighborSnippets', true),
		maxSnippetChars: c.get('maxSnippetChars', 2000),
		chainAfterAccept: c.get('chainAfterAccept', true),
		poolSize: c.get('poolSize', 1),
		warmup: c.get('warmup', true),
		idleShutdownMinutes: c.get('idleShutdownMinutes', 15),
		disabledLanguages: c.get('disabledLanguages', ['plaintext', 'scminput']),
		excludeFiles: c.get('excludeFiles', []),
		extraArgs: c.get('extraArgs', []),
	};
}

/** Settings whose change requires restarting the claude processes. */
export const ENGINE_SETTINGS = ['model', 'effort', 'claudePath', 'poolSize', 'warmup', 'idleShutdownMinutes', 'extraArgs']
	.map(k => `souffleur.${k}`);
