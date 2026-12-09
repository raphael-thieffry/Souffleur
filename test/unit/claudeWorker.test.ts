import * as assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ClaudeError, ClaudeWorker, RateLimitInfo, withoutParentSession } from '../../src/core/claudeWorker';
import { ClaudeEngine } from '../../src/core/engine';
import { FAKE_CLAUDE, FakeEnv, FakeRule, sleep } from './helpers';

const envs: FakeEnv[] = [];
const workers: ClaudeWorker[] = [];
after(() => {
	for (const w of workers) { w.stop(); }
	for (const e of envs) { e.cleanup(); }
});

function setup(rules: FakeRule[] = [], requestTimeoutMs?: number, interruptGraceMs?: number) {
	const env = new FakeEnv(rules);
	envs.push(env);
	const worker = new ClaudeWorker({
		binary: FAKE_CLAUDE,
		model: 'haiku',
		effort: 'low',
		systemPrompt: 'SYS',
		cwd: env.dir,
		env: env.env,
		requestTimeoutMs,
		interruptGraceMs,
	});
	workers.push(worker);
	return { env, worker };
}

test('passes the expected flags to claude', async () => {
	const { env, worker } = setup([{ match: 'hello', answer: 'hi' }]);
	await worker.run('hello');
	const argv: string[] = env.received()[0].argv;
	for (const flag of ['-p', '--input-format', '--output-format', '--include-partial-messages', '--no-session-persistence', '--strict-mcp-config']) {
		assert.ok(argv.includes(flag), `missing ${flag}`);
	}
	assert.equal(argv[argv.indexOf('--model') + 1], 'haiku');
	assert.equal(argv[argv.indexOf('--effort') + 1], 'low');
	assert.equal(argv[argv.indexOf('--tools') + 1], '');
	assert.equal(argv[argv.indexOf('--system-prompt') + 1], 'SYS');
	assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
});

test('streams text, reports ttft, rate limits, and clears between turns', async () => {
	const { env, worker } = setup([
		{ match: 'first', answer: '<completion>one</completion>' },
		{ match: 'second', answer: '<completion>two</completion>' },
	]);
	const partials: string[] = [];
	let rateLimit: RateLimitInfo | undefined;
	worker.onRateLimit = info => { rateLimit = info; };
	const r1 = await worker.run('first', { onText: t => partials.push(t) });
	assert.equal(r1.text, '<completion>one</completion>');
	assert.equal(r1.interrupted, false);
	assert.ok(r1.ttftMs !== undefined && r1.ttftMs >= 0);
	assert.ok(partials.length > 1, 'received several partial updates');
	assert.equal(rateLimit?.fiveHourUtilization, 0.25);
	const r2 = await worker.run('second');
	assert.equal(r2.text, '<completion>two</completion>');
	// A /clear also follows the last turn; it may not be logged yet.
	assert.deepEqual(env.userContents().slice(0, 3), ['first', '/clear', 'second']);
});

test('abort interrupts the generation and keeps the partial text', async () => {
	const { env, worker } = setup([{ match: 'long', answer: '<completion>' + 'x'.repeat(300) + '</completion>', tokenMs: 5 }]);
	const controller = new AbortController();
	const pending = worker.run('long', {
		signal: controller.signal,
		onText: t => { if (t.length > 30) { controller.abort(); } },
	});
	const result = await pending;
	assert.equal(result.interrupted, true);
	assert.ok(result.text.length >= 30 && result.text.length < 300);
	assert.ok(env.received().some(m => m.type === 'control_request' && m.request.subtype === 'interrupt'));
	// The process is still usable afterwards.
	env.setRules([{ match: 'again', answer: 'ok' }]);
	assert.equal((await worker.run('again')).text, 'ok');
});

test('aborting a queued turn never sends it', async () => {
	const { env, worker } = setup([{ match: 'slow', answer: 'done', delayMs: 100 }]);
	const first = worker.run('slow');
	const controller = new AbortController();
	const second = worker.run('never-sent', { signal: controller.signal });
	controller.abort();
	assert.deepEqual(await second, { text: '', interrupted: true, totalMs: 0 });
	await first;
	assert.ok(!env.userContents().includes('never-sent'));
});

test('a prompt interrupts an in-flight warm-up', async () => {
	const { worker } = setup([{ match: 'Reply with just', answer: 'OK', delayMs: 2000 }, { match: 'real', answer: 'answer' }]);
	const warm = worker.warmup();
	await sleep(50);
	const started = Date.now();
	const result = await worker.run('real');
	assert.equal(result.text, 'answer');
	assert.ok(Date.now() - started < 1500, 'did not wait for the warm-up');
	assert.equal((await warm).interrupted, true);
});

test('error results are classified', async () => {
	const { worker } = setup();
	await assert.rejects(worker.run('FAKE_AUTH_ERROR'), (err: ClaudeError) => err.kind === 'auth');
});

test('crash rejects pending turns and the next run restarts the process', async () => {
	const { worker } = setup([{ match: 'after', answer: 'alive' }]);
	let crashes = 0;
	worker.onCrash = () => { crashes++; };
	await assert.rejects(worker.run('FAKE_CRASH'), (err: ClaudeError) => err.kind === 'exit');
	assert.equal(crashes, 1);
	assert.equal(worker.running, false);
	assert.equal((await worker.run('after')).text, 'alive');
});

test('timeout kills a hung process', async () => {
	const { worker } = setup([], 300);
	await assert.rejects(worker.run('FAKE_HANG'), (err: ClaudeError) => err.kind === 'timeout');
});

test('timeout keeps the queued prompts and serves them from a fresh process', async () => {
	const { worker } = setup([{ match: 'next', answer: 'served' }], 300);
	const hung = worker.run('FAKE_HANG');
	const next = worker.run('next');
	await assert.rejects(hung, (err: ClaudeError) => err.kind === 'timeout');
	assert.equal((await next).text, 'served');
});

test('a process that ignores an interrupt is replaced', async () => {
	const { worker } = setup([{ match: 'next', answer: 'served' }], 10_000, 200);
	const controller = new AbortController();
	const deaf = worker.run('FAKE_DEAF', { signal: controller.signal });
	await sleep(50);
	const firstPid = worker.pid;
	controller.abort();
	const next = worker.run('next');
	assert.equal((await deaf).interrupted, true);
	assert.equal((await next).text, 'served');
	assert.notEqual(worker.pid, firstPid);
});

test('variables of a parent Claude Code session are not inherited', () => {
	const env = withoutParentSession({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_EFFORT: 'xhigh', CLAUDE_CODE_DISABLE_THINKING: '1' });
	assert.deepEqual(env, { PATH: '/bin', CLAUDE_CODE_DISABLE_THINKING: '1' });
});

test('missing binary is reported as a spawn error', async () => {
	const worker = new ClaudeWorker({ binary: '/nonexistent/claude', model: 'haiku', effort: 'low', systemPrompt: 'S', cwd: process.cwd() });
	await assert.rejects(worker.run('x'), (err: ClaudeError) => err.kind === 'spawn');
});

test('engine: a second request waits for the first one with a pool of 1', async () => {
	const env = new FakeEnv([{ match: 'a', answer: 'A', delayMs: 100 }, { match: 'b', answer: 'B' }]);
	envs.push(env);
	const engine = new ClaudeEngine({
		binary: FAKE_CLAUDE, model: 'haiku', effort: 'low', systemPrompt: 'S', cwd: env.dir, env: env.env,
		poolSize: 1, warmup: false, idleShutdownMs: 0,
	});
	try {
		const [a, b] = await Promise.all([engine.complete('a'), engine.complete('b')]);
		assert.equal(a.text, 'A');
		assert.equal(b.text, 'B');
		assert.equal(engine.runningProcesses, 1);
	} finally {
		engine.dispose();
	}
});

test('engine: pool of 2 serves requests in parallel', async () => {
	const env = new FakeEnv([{ match: 'a', answer: 'A', delayMs: 300 }, { match: 'b', answer: 'B' }]);
	envs.push(env);
	const engine = new ClaudeEngine({
		binary: FAKE_CLAUDE, model: 'haiku', effort: 'low', systemPrompt: 'S', cwd: env.dir, env: env.env,
		poolSize: 2, warmup: false, idleShutdownMs: 0,
	});
	try {
		engine.prewarm();
		const slow = engine.complete('a');
		const started = Date.now();
		assert.equal((await engine.complete('b')).text, 'B');
		assert.ok(Date.now() - started < 250, 'b did not wait for a');
		assert.equal((await slow).text, 'A');
	} finally {
		engine.dispose();
	}
});

test('engine: missing binary blocks requests', async () => {
	const engine = new ClaudeEngine({
		binary: '/nonexistent/claude', model: 'haiku', effort: 'low', systemPrompt: 'S', cwd: process.cwd(),
		poolSize: 1, warmup: false, idleShutdownMs: 0,
	});
	try {
		await assert.rejects(engine.complete('x'));
		await sleep(20);
		assert.equal(engine.blocked, true);
		await assert.rejects(engine.complete('x'), (err: ClaudeError) => err.kind === 'spawn');
	} finally {
		engine.dispose();
	}
});
