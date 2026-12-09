#!/usr/bin/env node
// Stand-in for `claude -p --input-format stream-json --output-format stream-json
// --include-partial-messages`, reproducing the message shapes observed with
// Claude Code 2.1.x. Used by the unit and integration tests so they are
// deterministic and don't consume any quota.
//
// Behaviour:
// - answers come from rules in $FAKE_CLAUDE_RULES (JSON file):
//     [{ "match": "<regex tested on the user message>", "answer": "...", "delayMs": 0, "tokenMs": 2 }]
//   first match wins; default answer is "<completion></completion>";
// - "/clear" resets (emits conversation_reset + an empty result);
// - a message containing FAKE_CRASH exits with code 3;
// - a message containing FAKE_AUTH_ERROR yields an error result;
// - a message containing FAKE_HANG never answers;
// - a message containing FAKE_DEAF never answers and ignores interrupts;
// - every stdin message is appended to $FAKE_CLAUDE_LOG (JSON lines) if set.
import * as fs from 'node:fs';
import * as readline from 'node:readline';

const readRules = () => process.env.FAKE_CLAUDE_RULES ? JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_RULES, 'utf8')) : [];
const logFile = process.env.FAKE_CLAUDE_LOG;
const session = 'fake-session';
const out = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const log = obj => { if (logFile) { fs.appendFileSync(logFile, JSON.stringify(obj) + '\n'); } };

if (logFile) { log({ argv: process.argv.slice(2) }); }

const queue = [];
let current = null;

function result(extra) {
	out({
		type: 'result', subtype: 'success', is_error: false, session_id: session, duration_ms: 1, num_turns: 1,
		usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 600, cache_creation_input_tokens: 0 },
		...extra,
	});
}

function finish() {
	current = null;
	if (queue.length > 0) { handle(queue.shift()); }
}

function handle(content) {
	current = { content, timers: [], text: '' };
	if (content === '/clear') {
		out({ type: 'conversation_reset', trigger: 'clear', session_id: session });
		out({ type: 'system', subtype: 'init', session_id: session, model: 'fake-haiku' });
		result({ result: '' });
		finish();
		return;
	}
	out({ type: 'system', subtype: 'init', session_id: session, model: 'fake-haiku', tools: [] });
	if (content.includes('FAKE_CRASH')) { process.exit(3); }
	if (content.includes('FAKE_HANG') || content.includes('FAKE_DEAF')) { return; }
	if (content.includes('FAKE_AUTH_ERROR')) {
		result({ subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' });
		finish();
		return;
	}
	const rule = readRules().find(r => new RegExp(r.match).test(content));
	const answer = rule?.answer ?? '<completion></completion>';
	const delayMs = rule?.delayMs ?? 0;
	const tokenMs = rule?.tokenMs ?? 1;
	const chunks = answer.match(/[\s\S]{1,3}/g) ?? [];
	const turn = current;
	let t = delayMs;
	turn.timers.push(setTimeout(() => {
		out({ type: 'stream_event', event: { type: 'message_start', message: { model: 'fake-haiku' } } });
		out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
	}, t));
	for (const chunk of chunks) {
		t += tokenMs;
		turn.timers.push(setTimeout(() => {
			turn.text += chunk;
			out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunk } } });
		}, t));
	}
	turn.timers.push(setTimeout(() => {
		out({ type: 'stream_event', event: { type: 'message_stop' } });
		out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] }, session_id: session });
		out({
			type: 'rate_limit_event',
			rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1792063200, unifiedWindows: { five_hour: { utilization: 0.25 }, seven_day: { utilization: 0.05 } } },
		});
		result({ result: answer });
		finish();
	}, t + 1));
}

function interrupt(requestId) {
	if (current?.content.includes('FAKE_DEAF')) { return; }
	out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { still_queued: [] } } });
	if (!current) { return; }
	for (const timer of current.timers) { clearTimeout(timer); }
	out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: current.text }] }, session_id: session });
	out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
	out({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', session_id: session, usage: { input_tokens: 0, output_tokens: 0 } });
	finish();
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
	if (!line.trim()) { return; }
	const msg = JSON.parse(line);
	log(msg);
	if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
		interrupt(msg.request_id);
	} else if (msg.type === 'user') {
		const content = typeof msg.message.content === 'string' ? msg.message.content : JSON.stringify(msg.message.content);
		if (current) { queue.push(content); } else { handle(content); }
	}
});
rl.on('close', () => process.exit(0));
