import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildUserMessage, CURSOR, SYSTEM_PROMPT } from '../../src/core/prompt';

test('user message marks the cursor once, with path, language and mode', () => {
	const msg = buildUserMessage({
		languageId: 'typescript',
		path: 'src/a.ts',
		prefix: 'const x = ',
		suffix: ';\n',
		snippets: [{ path: 'src/b.ts', text: 'export const y = 1;', score: 0.5 }],
		mode: 'line',
	});
	assert.equal(msg.split(CURSOR).length, 2);
	assert.match(msg, /<file path="src\/a.ts" language="typescript">\nconst x = <CURSOR\/>;\n\n<\/file>/);
	assert.match(msg, /<snippet path="src\/b.ts">\nexport const y = 1;\n<\/snippet>/);
	assert.match(msg, /<mode>line<\/mode>$/);
});

test('a cursor marker inside the file is escaped', () => {
	const msg = buildUserMessage({ languageId: 'xml', path: 'a.xml', prefix: `<a>${CURSOR}`, suffix: '', snippets: [], mode: 'line' });
	assert.equal(msg.split(CURSOR).length, 2);
});

test('system prompt describes the answer format', () => {
	assert.match(SYSTEM_PROMPT, /<completion>TEXT<\/completion>/);
});
