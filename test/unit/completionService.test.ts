import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunOptions, RunResult } from '../../src/core/claudeWorker';
import { Cancellation, CompletionBackend, CompletionInput, CompletionService, ServiceSettings } from '../../src/core/completionService';
import { sleep } from './helpers';

const settings: ServiceSettings = {
	debounceMs: 0,
	multiline: 'auto',
	maxLines: 12,
	maxPrefixChars: 6000,
	maxSuffixChars: 1500,
	neighborSnippets: true,
	maxSnippetChars: 2000,
};

/** Scripted backend: streams `answer` 3 characters every `tokenMs`. */
class FakeBackend implements CompletionBackend {
	calls: string[] = [];
	aborted = 0;
	constructor(public answer: (msg: string) => string, public tokenMs = 2) { }

	async complete(content: string, options: RunOptions = {}): Promise<RunResult> {
		this.calls.push(content);
		const answer = this.answer(content);
		let text = '';
		for (let i = 0; i < answer.length; i += 3) {
			if (options.signal?.aborted) {
				this.aborted++;
				return { text, interrupted: true, totalMs: 1 };
			}
			await sleep(this.tokenMs);
			text += answer.slice(i, i + 3);
			options.onText?.(text);
		}
		return { text, interrupted: false, totalMs: 1, ttftMs: 1 };
	}
}

function input(docPrefix: string, docSuffix = '\n', extra: Partial<CompletionInput> = {}): CompletionInput {
	return {
		docKey: 'file:///a.ts',
		offset: docPrefix.length,
		languageId: 'typescript',
		path: 'a.ts',
		docPrefix,
		docSuffix,
		explicit: false,
		afterAccept: false,
		...extra,
	};
}

function cancellation(): Cancellation & { abort(): void } {
	let aborted = false;
	const listeners: Array<() => void> = [];
	return {
		get aborted() { return aborted; },
		onAbort(l) { listeners.push(l); },
		abort() { aborted = true; listeners.forEach(l => l()); },
	};
}

test('requests, post-processes and caches', async () => {
	const backend = new FakeBackend(() => '<completion>compute(1);</completion>');
	const service = new CompletionService(backend, () => settings);
	const c = await service.provide(input('const x = '));
	assert.deepEqual(c, { insertText: 'compute(1);', replaceSuffixChars: 0 });
	assert.equal(backend.calls.length, 1);
	assert.match(backend.calls[0], /const x = <CURSOR\/>/);

	// Typing the suggestion: served from cache, no new request.
	const c2 = await service.provide(input('const x = comp'));
	assert.deepEqual(c2, { insertText: 'ute(1);', replaceSuffixChars: 0 });
	assert.equal(backend.calls.length, 1);
});

test('invalid middle-of-line positions are skipped unless explicit', async () => {
	const backend = new FakeBackend(() => '<completion>a</completion>');
	const service = new CompletionService(backend, () => settings);
	assert.equal(await service.provide(input('foo(', 'bar)\n')), undefined);
	assert.equal(backend.calls.length, 0);
	await service.provide(input('foo(', 'bar)\n', { explicit: true }));
	assert.equal(backend.calls.length, 1);
});

test('reuses the in-flight request when the user types what the model is writing', async () => {
	const backend = new FakeBackend(() => '<completion>computeTotal(items);</completion>', 15);
	const service = new CompletionService(backend, () => settings);
	const first = service.provide(input('const x = '));
	await sleep(40); // a few tokens streamed
	const second = await service.provide(input('const x = co'));
	assert.deepEqual(second, { insertText: 'mputeTotal(items);', replaceSuffixChars: 0 });
	assert.equal(backend.calls.length, 1);
	assert.equal((await first)?.insertText, 'computeTotal(items);');
});

test('aborts the in-flight request when the user diverges', async () => {
	const backend = new FakeBackend(m => m.includes('const y') ? '<completion>2;</completion>' : '<completion>computeTotal(items);</completion>', 15);
	const service = new CompletionService(backend, () => settings);
	const first = service.provide(input('const x = '));
	await sleep(40);
	const second = await service.provide(input('const y = '));
	assert.equal(second?.insertText, '2;');
	assert.equal(await first, undefined);
	assert.equal(backend.aborted, 1);
	assert.equal(backend.calls.length, 2);
});

test('debounce: a cancelled call never reaches the backend', async () => {
	const backend = new FakeBackend(() => '<completion>a</completion>');
	const service = new CompletionService(backend, () => ({ ...settings, debounceMs: 100 }));
	const cancel = cancellation();
	const pending = service.provide(input('let a = '), cancel);
	await sleep(20);
	cancel.abort();
	assert.equal(await pending, undefined);
	await sleep(120);
	assert.equal(backend.calls.length, 0);
});

test('a request started during the debounce is reused afterwards', async () => {
	const backend = new FakeBackend(() => '<completion>1;</completion>', 10);
	const service = new CompletionService(backend, () => ({ ...settings, debounceMs: 50 }));
	const automatic = service.provide(input('let a = '));
	await sleep(10);
	const explicit = service.provide(input('let a = ', '\n', { explicit: true }));
	assert.equal((await explicit)?.insertText, '1;');
	assert.equal((await automatic)?.insertText, '1;');
	assert.equal(backend.calls.length, 1);
});

test('explicit requests skip the debounce', async () => {
	const backend = new FakeBackend(() => '<completion>1;</completion>');
	const service = new CompletionService(backend, () => ({ ...settings, debounceMs: 5000 }));
	const started = Date.now();
	assert.equal((await service.provide(input('let a = ', '\n', { explicit: true })))?.insertText, '1;');
	assert.ok(Date.now() - started < 1000);
});

test('line mode stops the stream at the first newline', async () => {
	const backend = new FakeBackend(() => '<completion>first line;\nsecond line;\nthird line;\nfourth;</completion>', 5);
	const service = new CompletionService(backend, () => settings);
	const c = await service.provide(input('const a = 1;\nconst b = '));
	assert.equal(c?.insertText, 'first line;');
	assert.equal(backend.aborted, 1, 'generation was interrupted early');
});

test('editor cancellation does not abort the request; the result lands in the cache', async () => {
	const backend = new FakeBackend(() => '<completion>42;</completion>', 10);
	const service = new CompletionService(backend, () => settings);
	const cancel = cancellation();
	const pending = service.provide(input('const answer = '), cancel);
	await sleep(15);
	cancel.abort();
	assert.equal(await pending, undefined);
	await sleep(100);
	assert.equal(backend.aborted, 0);
	assert.equal((await service.provide(input('const answer = ')))?.insertText, '42;');
	assert.equal(backend.calls.length, 1);
});

test('neighbor snippets are included in the prompt', async () => {
	const backend = new FakeBackend(() => '<completion>x</completion>');
	const service = new CompletionService(backend, () => settings);
	await service.provide(input('const user = fetchUser(userId);\nconst p = buildProfile(', ')\n', {
		snippetSources: () => [{ path: 'api.ts', languageId: 'typescript', text: 'export function buildProfile(user: User, fetchUser: Fn, userId: string) {}' }],
	}));
	assert.match(backend.calls[0], /<snippet path="api.ts">/);
});
