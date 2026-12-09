import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompletionCache } from '../../src/core/cache';
import { decideMode, isValidCursorPosition } from '../../src/core/multiline';
import { jaccard, selectSnippets, tokenize } from '../../src/core/snippets';

const doc = 'file:///a.ts';

test('cache: exact position hit', () => {
	const cache = new CompletionCache();
	const prefix = 'const x = ';
	cache.store(doc, prefix.length, prefix, ';\n', { insertText: 'compute(1)', replaceSuffixChars: 0 });
	assert.deepEqual(cache.lookup(doc, prefix.length, prefix, ';\n'), { insertText: 'compute(1)', replaceSuffixChars: 0 });
});

test('cache: typing as suggested returns the remainder', () => {
	const cache = new CompletionCache();
	const prefix = 'const x = ';
	cache.store(doc, prefix.length, prefix, ';\n', { insertText: 'compute(1)', replaceSuffixChars: 0 });
	const typed = prefix + 'comp';
	assert.deepEqual(cache.lookup(doc, typed.length, typed, ';\n'), { insertText: 'ute(1)', replaceSuffixChars: 0 });
});

test('cache: diverging text, other document, changed suffix or fully typed miss', () => {
	const cache = new CompletionCache();
	const prefix = 'const x = ';
	cache.store(doc, prefix.length, prefix, ';\n', { insertText: 'compute(1)', replaceSuffixChars: 0 });
	const other = prefix + 'cal';
	assert.equal(cache.lookup(doc, other.length, other, ';\n'), undefined);
	assert.equal(cache.lookup('file:///b.ts', prefix.length, prefix, ';\n'), undefined);
	assert.equal(cache.lookup(doc, prefix.length, prefix, '; // changed\n'), undefined);
	const full = prefix + 'compute(1)';
	assert.equal(cache.lookup(doc, full.length, full, ';\n'), undefined);
});

test('cache: backspace to an earlier position shows its suggestion again', () => {
	const cache = new CompletionCache();
	const p1 = 'let a = ';
	const p2 = 'let a = 4';
	cache.store(doc, p1.length, p1, '\n', { insertText: 'foo()', replaceSuffixChars: 0 });
	cache.store(doc, p2.length, p2, '\n', { insertText: '2;', replaceSuffixChars: 0 });
	assert.equal(cache.lookup(doc, p1.length, p1, '\n')?.insertText, 'foo()');
});

test('cache: bounded size', () => {
	const cache = new CompletionCache(3);
	for (let i = 0; i < 10; i++) {
		const p = `x${i} = `;
		cache.store(doc, p.length + i * 100, p, '', { insertText: 'v', replaceSuffixChars: 0 });
	}
	assert.equal(cache.size, 3);
});

test('valid cursor positions (Copilot rule)', () => {
	assert.ok(isValidCursorPosition(''));
	assert.ok(isValidCursorPosition('   '));
	assert.ok(isValidCursorPosition(')'));
	assert.ok(isValidCursorPosition('");'));
	assert.ok(isValidCursorPosition(') {'));
	assert.ok(!isValidCursorPosition('foo)'));
	assert.ok(!isValidCursorPosition(' + b'));
});

test('decideMode', () => {
	assert.equal(decideMode('foo(', ')\n', 'auto'), 'line');
	assert.equal(decideMode('foo(', ')\n', 'always'), 'line', 'mid-line is always single line');
	assert.equal(decideMode('if (x) {\n  ', '\n}', 'auto'), 'block', 'blank line');
	assert.equal(decideMode('if (x) {', '\n}', 'auto'), 'block', 'after an opener');
	assert.equal(decideMode('def f(x):', '\n', 'auto'), 'block');
	assert.equal(decideMode('const x = 1', '\n', 'auto'), 'line');
	assert.equal(decideMode('const x = 1', '\n', 'auto', true), 'block', 'after accept');
	assert.equal(decideMode('if (x) {', '\n}', 'never'), 'line');
});

test('tokenize drops stop words and punctuation', () => {
	assert.deepEqual([...tokenize('const userName = getUser(id); return userName')].sort(), ['getUser', 'id', 'userName']);
	assert.equal(jaccard(new Set(['a', 'b']), new Set(['b', 'c'])), 1 / 3);
});

test('selectSnippets picks the most similar window of same-family files', () => {
	const reference = 'const user = await fetchUser(userId);\nconst profile = buildProfile(user';
	const sources = [
		{ path: 'api.ts', languageId: 'typescript', text: 'export async function fetchUser(userId: string) {\n  return db.users.get(userId);\n}\nexport function buildProfile(user: User) {\n  return { name: user.name };\n}' },
		{ path: 'unrelated.ts', languageId: 'typescript', text: 'export const PI = 3.14;\nexport function area(r: number) { return PI * r * r; }' },
		{ path: 'api.py', languageId: 'python', text: 'def fetchUser(userId):\n    return buildProfile(user)' },
	];
	const snippets = selectSnippets(reference, 'typescript', sources);
	assert.equal(snippets.length, 1);
	assert.equal(snippets[0].path, 'api.ts');
	assert.match(snippets[0].text, /buildProfile/);
});

test('selectSnippets respects the character budget', () => {
	const text = Array.from({ length: 40 }, () => 'const total = fetchUser(userId);').join('\n');
	const snippets = selectSnippets('fetchUser(userId)', 'javascript', [{ path: 'a.js', languageId: 'javascript', text }], { maxChars: 50 });
	assert.ok(snippets[0].text.length <= 50);
});

test('decideMode: Rust/C++ paths ending in :: are not block openers', () => {
	assert.equal(decideMode('let v: Vec<String> = Vec::', '\n', 'auto'), 'line');
});
