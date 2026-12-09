import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractAnswer, postProcess, PostProcessOptions, shouldStopEarly, stripEcho } from '../../src/core/postprocess';

const opts = (prefix: string, suffix: string, mode: 'line' | 'block' = 'line', languageId = 'typescript'): PostProcessOptions =>
	({ prefix, suffix, mode, maxLines: 12, languageId });

test('extractAnswer: tags, partial tags, fences, cursor marker', () => {
	assert.deepEqual(extractAnswer('<completion>abc</completion>'), { text: 'abc', complete: true });
	assert.deepEqual(extractAnswer('<completion>abc</compl'), { text: 'abc', complete: false });
	assert.deepEqual(extractAnswer('<compl'), { text: '', complete: false });
	assert.equal(extractAnswer('Sure: <completion>x</completion> done').text, 'x');
	assert.equal(extractAnswer('<completion>```ts\nfoo()\n```</completion>').text, 'foo()');
	assert.equal(extractAnswer('<completion>a<CURSOR/>b</completion>').text, 'ab');
	assert.equal(extractAnswer('plain text without tags').text, 'plain text without tags');
	assert.equal(extractAnswer('<completion>```\nkeep\n```</completion>', 'markdown').text, '```\nkeep\n```');
});

test('end of line: plain continuation', () => {
	assert.deepEqual(postProcess('<completion>a + b;</completion>', opts('function add(a, b) {\n  return ', '\n}')), {
		insertText: 'a + b;',
		replaceSuffixChars: 0,
	});
});

test('line mode keeps only the first line', () => {
	const c = postProcess('<completion>a + b;\n}\n</completion>', opts('  return ', '\n'));
	assert.equal(c?.insertText, 'a + b;');
});

test('echo of the current line is removed', () => {
	const c = postProcess('<completion>const total = items.length;</completion>', opts('function f(items) {\n  const total = ', '\n}'));
	assert.equal(c?.insertText, 'items.length;');
});

test('echo of previous lines is removed', () => {
	assert.equal(stripEcho('def f(x):\n    return x', 'import os\ndef f(x):\n    '), 'return x');
	assert.equal(stripEcho('xy', 'abc\nx'), 'xy', 'short echoes are not stripped');
});

test('blank line: formatting newline and duplicated indentation are removed', () => {
	const prefix = 'def area(r):\n    ';
	const c = postProcess('<completion>\n    return 3.14159 * r * r</completion>', opts(prefix, '\n', 'block', 'python'));
	assert.equal(c?.insertText, 'return 3.14159 * r * r');
});

test('mid-line: closing characters already present are not duplicated', () => {
	const c = postProcess('<completion>a, b)</completion>', opts('console.log(', ')\n'));
	assert.deepEqual(c, { insertText: 'a, b', replaceSuffixChars: 0 });
});

test('mid-line: completion that rewrites the rest of the line replaces it', () => {
	const c = postProcess('<completion>a, b);</completion>', opts('foo(', ')\n'));
	assert.deepEqual(c, { insertText: 'a, b);', replaceSuffixChars: 1 });
});

test('mid-line: plain insertion before the closing characters', () => {
	const c = postProcess('<completion>a, b</completion>', opts('foo(', ');\n'));
	assert.deepEqual(c, { insertText: 'a, b', replaceSuffixChars: 0 });
});

test('block: stops after the line that closes the block', () => {
	const prefix = 'function f(x) {';
	const raw = '<completion>\n  if (x > 0) {\n    return x;\n  }\n  return -x;\n}\n\nfunction g() {\n  return 1;\n}</completion>';
	const c = postProcess(raw, opts(prefix, '\n', 'block'));
	assert.equal(c?.insertText, '\n  if (x > 0) {\n    return x;\n  }\n  return -x;\n}');
});

test('block: closing line already in the suffix is dropped', () => {
	const prefix = 'function f(x) {\n  ';
	const raw = '<completion>return x * 2;\n}</completion>';
	const c = postProcess(raw, opts(prefix, '\n}\n', 'block'));
	assert.equal(c?.insertText, 'return x * 2;');
});

test('block: python dedent ends the block', () => {
	const prefix = 'class A:\n    def f(self):\n        ';
	const raw = '<completion>x = 1\n        return x\n\n    def g(self):\n        return 2</completion>';
	const c = postProcess(raw, opts(prefix, '\n', 'block', 'python'));
	assert.equal(c?.insertText, 'x = 1\n        return x');
});

test('block: after an opener, the next sibling definition is cut', () => {
	const prefix = 'class A:\n    def f(self):';
	const raw = '<completion>\n        return 1\n\n    def g(self):\n        return 2</completion>';
	const c = postProcess(raw, opts(prefix, '\n', 'block', 'python'));
	assert.equal(c?.insertText, '\n        return 1');
});

test('block: maxLines is enforced', () => {
	const raw = '<completion>' + Array.from({ length: 30 }, (_, i) => `x${i} = ${i}`).join('\n') + '</completion>';
	const c = postProcess(raw, { ...opts('', '', 'block', 'python'), maxLines: 5 });
	assert.equal(c?.insertText.split('\n').length, 5);
});

test('empty, duplicated or repetitive answers are discarded', () => {
	assert.equal(postProcess('<completion></completion>', opts('x = ', '\n')), undefined);
	assert.equal(postProcess('<completion>   </completion>', opts('x = ', '\n')), undefined);
	// Exactly what already follows the cursor.
	assert.equal(postProcess('<completion>return a;</completion>', opts('  ', 'return a;\n}', 'block')), undefined);
	// Runaway repetition.
	assert.equal(postProcess('<completion>foo();\nfoo();\nfoo();\nfoo();</completion>', opts('', '', 'block')), undefined);
});

test('shouldStopEarly', () => {
	assert.equal(shouldStopEarly('<completion>abc', 'line', 12, 'x = '), false);
	assert.equal(shouldStopEarly('<completion>abc\nde', 'line', 12, 'x = '), true);
	assert.equal(shouldStopEarly('<completion>\n  abc', 'line', 12, '  '), false, 'leading newline on a blank line is formatting');
	assert.equal(shouldStopEarly('<completion>abc</completion>', 'block', 12, ''), true);
	assert.equal(shouldStopEarly('<completion>' + 'l\n'.repeat(20), 'block', 12, ''), true);
	assert.equal(shouldStopEarly('<completion>' + 'l\n'.repeat(5), 'block', 12, ''), false);
});
