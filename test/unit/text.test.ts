import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { indentWidth, isSubsequence, truncatePrefix, truncateSuffix } from '../../src/core/text';

test('truncatePrefix keeps whole lines at the end', () => {
	assert.equal(truncatePrefix('aaa\nbbb\nccc', 100), 'aaa\nbbb\nccc');
	assert.equal(truncatePrefix('aaa\nbbb\nccc', 6), 'ccc');
	assert.equal(truncatePrefix('aaa\nbbb\nccc', 8), 'bbb\nccc');
});

test('truncateSuffix keeps whole lines at the start', () => {
	assert.equal(truncateSuffix(')\nbbb\nccc', 100), ')\nbbb\nccc');
	assert.equal(truncateSuffix(')\nbbb\nccc', 5), ')\n');
});

test('indentWidth counts tabs', () => {
	assert.equal(indentWidth('    x'), 4);
	assert.equal(indentWidth('\tx'), 4);
	assert.equal(indentWidth('\t  x', 2), 4);
});

test('isSubsequence', () => {
	assert.ok(isSubsequence(')', 'a, b);'));
	assert.ok(isSubsequence(') {', 'x > 0) {'));
	assert.ok(!isSubsequence(');', 'a, b)'));
});
