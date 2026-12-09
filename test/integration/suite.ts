/**
 * Integration tests, executed inside the VS Code extension host. A tiny
 * runner instead of mocha keeps the dev dependencies minimal.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import type { SouffleurApi } from '../../src/extension';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

const fake = process.env.SOUFFLEUR_FAKE_CLAUDE!;
const rulesFile = process.env.FAKE_CLAUDE_RULES!;
const logFile = process.env.FAKE_CLAUDE_LOG!;

function setRules(rules: Array<{ match: string; answer: string; delayMs?: number }>): void {
	fs.writeFileSync(rulesFile, JSON.stringify(rules));
}

function prompts(): string[] {
	if (!fs.existsSync(logFile)) { return []; }
	return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
		.map(l => JSON.parse(l))
		.filter(m => m.type === 'user' && m.message.content !== '/clear')
		.map(m => m.message.content as string);
}

async function configure(values: Record<string, unknown>): Promise<void> {
	const config = vscode.workspace.getConfiguration('souffleur');
	for (const [key, value] of Object.entries(values)) {
		await config.update(key, value, vscode.ConfigurationTarget.Global);
	}
	await sleep(50);
}

async function openEditor(content: string, language: string, line: number, character: number): Promise<vscode.TextEditor> {
	const doc = await vscode.workspace.openTextDocument({ content, language });
	const editor = await vscode.window.showTextDocument(doc);
	const pos = new vscode.Position(line, character);
	editor.selection = new vscode.Selection(pos, pos);
	return editor;
}

const invoke: vscode.InlineCompletionContext = {
	triggerKind: vscode.InlineCompletionTriggerKind.Invoke,
	selectedCompletionInfo: undefined,
};
const automatic: vscode.InlineCompletionContext = {
	triggerKind: vscode.InlineCompletionTriggerKind.Automatic,
	selectedCompletionInfo: undefined,
};
const token = () => new vscode.CancellationTokenSource().token;

/** Triggers inline suggestions and accepts the first one, retrying while the request runs. */
async function triggerAndAccept(editor: vscode.TextEditor, timeoutMs = 5000): Promise<boolean> {
	const before = editor.document.getText();
	const deadline = Date.now() + timeoutMs;
	await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
	while (Date.now() < deadline) {
		await sleep(150);
		await vscode.commands.executeCommand('editor.action.inlineSuggest.commit');
		if (editor.document.getText() !== before) { return true; }
	}
	return false;
}

let api: SouffleurApi;

test('activates and exposes its API', async () => {
	const ext = vscode.extensions.getExtension('local.souffleur');
	assert.ok(ext, 'extension found');
	api = await ext.activate() as SouffleurApi;
	assert.ok(api.service && api.provider);
	await configure({ claudePath: fake, debounceMs: 0, warmup: false, chainAfterAccept: false });
	assert.ok(api.getEngine(), 'engine created with the fake binary');
});

test('provider returns the model completion at the cursor', async () => {
	setRules([{ match: 'function add', answer: '<completion>a + b;</completion>' }]);
	const editor = await openEditor('function add(a: number, b: number) {\n  return \n}\n', 'typescript', 1, 9);
	const items = await api.provider.provideInlineCompletionItems(editor.document, editor.selection.active, invoke, token());
	assert.equal(items?.length, 1);
	assert.equal(items![0].insertText, 'a + b;');
	assert.ok(items![0].range!.isEmpty);
	const prompt = prompts().at(-1)!;
	assert.match(prompt, /return <CURSOR\/>\n}/);
	assert.match(prompt, /language="typescript"/);
});

test('mid-line completion replaces the closing characters it rewrites', async () => {
	setRules([{ match: 'console\\.log\\(<CURSOR', answer: '<completion>"hello");</completion>' }]);
	const editor = await openEditor('console.log()\n', 'javascript', 0, 12);
	const items = await api.provider.provideInlineCompletionItems(editor.document, editor.selection.active, invoke, token());
	assert.equal(items![0].insertText, '"hello");');
	assert.equal(items![0].range!.end.character, 13);
});

test('ghost text can be accepted with the real inline-suggest commands', async () => {
	setRules([{ match: 'const greeting', answer: '<completion>"bonjour";</completion>' }]);
	const editor = await openEditor('const greeting = \n', 'typescript', 0, 17);
	assert.ok(await triggerAndAccept(editor), 'suggestion accepted');
	assert.equal(editor.document.getText(), 'const greeting = "bonjour";\n');
});

test('typing the suggestion is served from the cache', async () => {
	setRules([{ match: 'const total', answer: '<completion>computeTotal(items);</completion>' }]);
	const editor = await openEditor('const total = \n', 'typescript', 0, 14);
	await api.provider.provideInlineCompletionItems(editor.document, editor.selection.active, invoke, token());
	const requests = prompts().length;
	await editor.edit(b => b.insert(new vscode.Position(0, 14), 'comp'));
	const items = await api.provider.provideInlineCompletionItems(editor.document, new vscode.Position(0, 18), automatic, token());
	assert.equal(items![0].insertText, 'uteTotal(items);');
	assert.equal(prompts().length, requests, 'no new request');
});

test('disabled languages and paused auto-trigger are respected', async () => {
	setRules([{ match: '.', answer: '<completion>x</completion>' }]);
	const plain = await openEditor('hello ', 'plaintext', 0, 6);
	assert.equal(await api.provider.provideInlineCompletionItems(plain.document, plain.selection.active, invoke, token()), undefined);

	await configure({ autoTrigger: false });
	const editor = await openEditor('let a = \n', 'typescript', 0, 8);
	assert.equal(await api.provider.provideInlineCompletionItems(editor.document, editor.selection.active, automatic, token()), undefined);
	const items = await api.provider.provideInlineCompletionItems(editor.document, editor.selection.active, invoke, token());
	assert.equal(items?.length, 1, 'explicit requests still work');
	await configure({ autoTrigger: true });
});

test('accepting chains a multi-line request for what comes next', async () => {
	await configure({ chainAfterAccept: true });
	setRules([
		{ match: 'mode>block', answer: '<completion>\n  return x * 2;\n}</completion>' },
		{ match: 'function double', answer: '<completion>(x: number) {</completion>' },
	]);
	const editor = await openEditor('function double\n', 'typescript', 0, 15);
	const count = prompts().length;
	assert.ok(await triggerAndAccept(editor));
	await sleep(500);
	const newPrompts = prompts().slice(count);
	assert.ok(newPrompts.some(p => p.includes('<mode>block</mode>')), 'a block request followed the accept');
	await configure({ chainAfterAccept: false });
});

test('secret files are excluded, also as context snippets', async () => {
	setRules([{ match: '.', answer: '<completion>x</completion>' }]);
	const path = require('node:path') as typeof import('node:path');
	const os = require('node:os') as typeof import('node:os');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'souffleur-secret-'));
	try {
		// No suggestion inside a .env file.
		const envFile = path.join(dir, '.env');
		fs.writeFileSync(envFile, 'API_TOKEN=supersecretvalue\nAPI_URL=');
		const envDoc = await vscode.workspace.openTextDocument(envFile);
		const end = new vscode.Position(1, 8);
		assert.equal(await api.provider.provideInlineCompletionItems(envDoc, end, invoke, token()), undefined);

		// A JavaScript file under secrets/ would be a perfect snippet match if it were not excluded.
		fs.mkdirSync(path.join(dir, 'secrets'));
		const secretJs = path.join(dir, 'secrets', 'config.js');
		fs.writeFileSync(secretJs, 'export const API_TOKEN = "supersecretvalue";\nexport const API_URL = "https://example.com";\n');
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(secretJs));
		const editor = await openEditor('import { API_TOKEN, API_URL } from "./secrets/config.js";\nconst headers = { Authorization: API_TOKEN, url: \n', 'javascript', 1, 50);
		await api.provider.provideInlineCompletionItems(editor.document, editor.selection.active, invoke, token());
		const last = prompts().at(-1)!;
		assert.match(last, /const headers/);
		assert.ok(!last.includes('supersecretvalue'), 'secret never sent');

		// Control: the same file outside secrets/ is used as context.
		const publicJs = path.join(dir, 'config.js');
		fs.writeFileSync(publicJs, 'export const API_TOKEN = "publicvalue";\nexport const API_URL = "https://example.com";\n');
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(publicJs));
		const again = await vscode.window.showTextDocument(editor.document);
		await again.edit(b => b.insert(new vscode.Position(1, 50), ' '));
		await api.provider.provideInlineCompletionItems(editor.document, new vscode.Position(1, 51), invoke, token());
		assert.ok(prompts().at(-1)!.includes('publicvalue'), 'non-secret neighbor file is used as a snippet');
	} finally {
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('editing a file starts claude ahead of the first request', async () => {
	api.getEngine()!.stop();
	assert.equal(api.getEngine()!.runningProcesses, 0);
	const editor = await openEditor('let ready = \n', 'typescript', 0, 12);
	await configure({ autoTrigger: false }); // no request, only the prewarm
	await editor.edit(b => b.insert(new vscode.Position(0, 12), 't'));
	await sleep(100);
	assert.equal(api.getEngine()!.runningProcesses, 1);
	await configure({ autoTrigger: true });
});

test('status bar stats count requests and cache hits', async () => {
	const stats = api.getStats();
	assert.ok(stats.requests >= 4, `requests=${stats.requests}`);
	assert.ok(stats.cacheHits >= 1, `cacheHits=${stats.cacheHits}`);
	assert.equal(stats.errors, 0, stats.lastError);
});

if (process.env.SOUFFLEUR_E2E_REAL === '1') {
	test('end to end with the real claude binary (Haiku, subscription)', async () => {
		await configure({ claudePath: process.env.SOUFFLEUR_REAL_CLAUDE ?? '', warmup: true });
		assert.ok(api.getEngine(), 'real claude binary resolved');
		const editor = await openEditor(
			'def celsius_to_fahrenheit(c):\n    return \n',
			'python', 1, 11,
		);
		const started = Date.now();
		const items = await api.provider.provideInlineCompletionItems(editor.document, editor.selection.active, invoke, token());
		const elapsed = Date.now() - started;
		console.log(`    real completion in ${elapsed} ms: ${JSON.stringify(items?.[0]?.insertText)}`);
		assert.ok(items && items.length === 1, 'got a completion');
		assert.match(String(items![0].insertText), /c\s*\*\s*9\s*\/\s*5|9\s*\/\s*5\s*\*\s*c|1\.8/);
		assert.ok(await triggerAndAccept(editor, 15000), 'accepted through the real commands');
		console.log(`    document: ${JSON.stringify(editor.document.getText())}`);
	});
}

export async function run(): Promise<void> {
	const failures: string[] = [];
	for (const [name, fn] of tests) {
		const started = Date.now();
		try {
			await fn();
			console.log(`  ✔ ${name} (${Date.now() - started} ms)`);
		} catch (err) {
			failures.push(name);
			console.log(`  ✘ ${name}\n    ${(err as Error).stack ?? err}`);
		}
	}
	console.log(`\n${tests.length - failures.length}/${tests.length} integration tests passed`);
	if (failures.length > 0) {
		throw new Error(`${failures.length} integration test(s) failed`);
	}
}
