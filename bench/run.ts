/**
 * Quality and latency benchmark against the real `claude` binary.
 *
 *   npm run bench                 # everything
 *   npm run bench -- variants     # prompt format comparison only
 *   npm run bench -- latency      # latency vs prompt size only
 *
 * BENCH_VARIANTS=tags restricts the prompt variants, BENCH_CASES=id1,id2 the cases.
 * Every request goes through the user's subscription, like the extension.
 * Environment: CLAUDE_PATH (binary), BENCH_CWD (working directory of claude).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RunResult } from '../src/core/claudeWorker';
import { CompletionInput, CompletionService, ServiceSettings } from '../src/core/completionService';
import { ClaudeEngine } from '../src/core/engine';
import { SYSTEM_PROMPT } from '../src/core/prompt';
import { resolveClaudeBinary } from '../src/core/resolveBinary';
import { Completion } from '../src/core/types';
import { BenchCase, CASES, splitCase } from './cases';

const SETTINGS: ServiceSettings = {
	debounceMs: 0,
	multiline: 'auto',
	maxLines: 12,
	maxPrefixChars: 6000,
	maxSuffixChars: 1500,
	neighborSnippets: true,
	maxSnippetChars: 2000,
};

/** Variant without answer tags: the model must output the bare insertion. */
const RAW_SYSTEM_PROMPT = SYSTEM_PROMPT
	.replace(/Answer format:.*\n/, 'Answer with only the text to insert at the cursor, verbatim. Write nothing else.\n')
	.replace(/- If nothing useful can be predicted, answer .*\n/, '- If nothing useful can be predicted, answer with an empty message.\n');

const binary = resolveClaudeBinary(process.env.CLAUDE_PATH);
if (!binary) {
	console.error('claude binary not found');
	process.exit(1);
}
const cwd = process.env.BENCH_CWD ?? path.join(os.tmpdir(), 'souffleur-bench');
fs.mkdirSync(cwd, { recursive: true });

function makeEngine(systemPrompt: string): ClaudeEngine {
	return new ClaudeEngine({
		binary: binary!, model: process.env.BENCH_MODEL ?? 'haiku', effort: 'low', systemPrompt, cwd,
		poolSize: 1, warmup: true, idleShutdownMs: 0,
	});
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();

function levenshtein(a: string, b: string): number {
	const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let diag = prev[0];
		prev[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const tmp = prev[j];
			prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
			diag = tmp;
		}
	}
	return prev[b.length];
}

function similarity(a: string, b: string): number {
	const x = normalize(a);
	const y = normalize(b);
	if (x.length === 0 && y.length === 0) { return 1; }
	return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/**
 * The part of the document that differs between the completed text and the
 * target: completion + rest of the document vs expected + rest, with the
 * common tail removed. Fair for mid-line completions that replace `)`.
 */
function changedRegions(suffix: string, expected: string, c: Completion | undefined): [string, string] {
	const got = c ? c.insertText + suffix.slice(c.replaceSuffixChars) : suffix;
	const target = expected + suffix;
	let k = 0;
	while (k < got.length && k < target.length && got[got.length - 1 - k] === target[target.length - 1 - k]) { k++; }
	return [got.slice(0, got.length - k), target.slice(0, target.length - k)];
}

interface Row {
	variant: string;
	id: string;
	category: string;
	mode?: string;
	expected: string;
	got: string | null;
	exact: boolean;
	similarity: number;
	ttftMs?: number;
	totalMs?: number;
	stoppedEarly?: boolean;
	promptChars?: number;
	outputTokens?: number;
}

async function runCase(engine: ClaudeEngine, variant: string, c: BenchCase, withNeighbors: boolean): Promise<Row> {
	const { prefix, expected, suffix } = splitCase(c);
	const service = new CompletionService(engine, () => SETTINGS);
	let result: RunResult | undefined;
	let mode: string | undefined;
	let promptChars: number | undefined;
	service.listener = e => {
		if (e.type === 'request-end') {
			result = e.result;
			mode = e.mode;
			promptChars = e.promptChars;
			if (e.error) { console.error(`  ${c.id}: ${e.error.message}`); }
		}
	};
	const input: CompletionInput = {
		docKey: `bench://${variant}/${c.id}`,
		offset: prefix.length,
		languageId: c.languageId,
		path: c.path,
		docPrefix: prefix,
		docSuffix: suffix,
		explicit: true,
		afterAccept: false,
		snippetSources: withNeighbors && c.neighbors ? () => c.neighbors! : undefined,
	};
	const completion = await service.provide(input);
	const [gotRegion, targetRegion] = changedRegions(suffix, expected, completion);
	return {
		variant,
		id: c.id,
		category: c.category,
		mode,
		expected,
		got: completion ? completion.insertText : null,
		exact: normalize(gotRegion) === normalize(targetRegion),
		similarity: similarity(gotRegion, targetRegion),
		ttftMs: result?.ttftMs,
		totalMs: result?.totalMs,
		stoppedEarly: result?.interrupted,
		promptChars,
		outputTokens: result?.usage?.outputTokens,
	};
}

function percentile(values: number[], p: number): number {
	const v = [...values].sort((a, b) => a - b);
	if (v.length === 0) { return NaN; }
	return v[Math.min(v.length - 1, Math.floor(p * v.length))];
}

function summarize(rows: Row[], label: string): string {
	const ttft = rows.map(r => r.ttftMs).filter((x): x is number => x !== undefined);
	const total = rows.map(r => r.totalMs).filter((x): x is number => x !== undefined);
	const exact = rows.filter(r => r.exact).length;
	const sim = rows.reduce((s, r) => s + r.similarity, 0) / rows.length;
	return `${label.padEnd(26)} exact ${exact}/${rows.length} (${Math.round(100 * exact / rows.length)} %)  ` +
		`similarité moy. ${sim.toFixed(2)}  ttft p50 ${percentile(ttft, 0.5)} ms p90 ${percentile(ttft, 0.9)} ms  ` +
		`total p50 ${percentile(total, 0.5)} ms p90 ${percentile(total, 0.9)} ms`;
}

function printRows(rows: Row[]): void {
	for (const r of rows) {
		console.log(
			`${r.exact ? '✔' : '✘'} ${r.variant.padEnd(5)} ${r.id.padEnd(14)} ${String(r.mode).padEnd(5)} ` +
			`sim ${r.similarity.toFixed(2)} ttft ${String(r.ttftMs).padStart(5)} total ${String(r.totalMs).padStart(5)}` +
			`${r.stoppedEarly ? ' (stop)' : '       '} -> ${JSON.stringify(r.got)?.slice(0, 70)}`,
		);
	}
}

async function variants(): Promise<Row[]> {
	const rows: Row[] = [];
	const onlyVariants = process.env.BENCH_VARIANTS?.split(',');
	const onlyCases = process.env.BENCH_CASES?.split(',');
	const cases = CASES.filter(c => !onlyCases || onlyCases.includes(c.id));
	const allVariants = [['tags', SYSTEM_PROMPT], ['raw', RAW_SYSTEM_PROMPT]] as const;
	for (const [variant, prompt] of allVariants.filter(([v]) => !onlyVariants || onlyVariants.includes(v))) {
		const engine = makeEngine(prompt);
		engine.prewarm();
		await sleep(4000);
		for (const c of cases) {
			rows.push(await runCase(engine, variant, c, true));
		}
		if (variant === 'tags') {
			for (const c of cases.filter(x => x.neighbors)) {
				rows.push(await runCase(engine, 'noctx', c, false));
			}
		}
		engine.dispose();
	}
	printRows(rows);
	console.log();
	console.log(summarize(rows.filter(r => r.variant === 'tags'), 'balises <completion>'));
	console.log(summarize(rows.filter(r => r.variant === 'raw'), 'texte brut'));
	for (const cat of ['line', 'mid-line', 'block', 'cross-file']) {
		console.log(summarize(rows.filter(r => r.variant === 'tags' && r.category === cat), `  balises / ${cat}`));
	}
	console.log(summarize(rows.filter(r => r.variant === 'noctx'), 'cross-file SANS extraits'));
	console.log(summarize(rows.filter(r => r.variant === 'tags' && r.category === 'cross-file'), 'cross-file AVEC extraits'));
	return rows;
}

async function latency(): Promise<Row[]> {
	// A long file made of all the case texts, cursor on a fresh line at the end.
	const body = CASES.map(c => c.text.replace(/[⟦⟧]/g, '')).join('\n');
	const big = Array.from({ length: 4 }, () => body).join('\n');
	const engine = makeEngine(SYSTEM_PROMPT);
	engine.prewarm();
	await sleep(4000);
	const rows: Row[] = [];
	for (const maxPrefixChars of [1500, 6000, 20000]) {
		for (let i = 0; i < 4; i++) {
			// A unique line right above the cursor defeats prompt caching between repetitions.
			const prefix = `${big}\n// request ${maxPrefixChars}-${i}-${Math.random().toString(36).slice(2)}\nfunction sum(values: number[]): number {\n  return `;
			const settings = { ...SETTINGS, maxPrefixChars, neighborSnippets: false };
			const service = new CompletionService(engine, () => settings);
			let result: RunResult | undefined;
			let promptChars = 0;
			service.listener = e => { if (e.type === 'request-end') { result = e.result; promptChars = e.promptChars; } };
			await service.provide({
				docKey: `bench://latency/${maxPrefixChars}/${i}`, offset: prefix.length, languageId: 'typescript', path: 'src/big.ts',
				docPrefix: prefix, docSuffix: '\n}\n', explicit: true, afterAccept: false,
			});
			rows.push({
				variant: `p${maxPrefixChars}`, id: `rep${i}`, category: 'latency', expected: '', got: null, exact: false, similarity: 0,
				ttftMs: result?.ttftMs, totalMs: result?.totalMs, promptChars, outputTokens: result?.usage?.outputTokens,
			});
		}
	}
	engine.dispose();
	for (const v of ['p1500', 'p6000', 'p20000']) {
		const r = rows.filter(x => x.variant === v);
		console.log(`${v.padEnd(7)} prompt ~${r[0].promptChars} chars  ttft ${r.map(x => x.ttftMs).join(', ')} ms  total ${r.map(x => x.totalMs).join(', ')} ms`);
	}
	return rows;
}

async function main(): Promise<void> {
	const which = process.argv[2] ?? 'all';
	const rows: Row[] = [];
	if (which === 'all' || which === 'variants') { rows.push(...await variants()); }
	if (which === 'all' || which === 'latency') { rows.push(...await latency()); }
	const dir = path.resolve(__dirname, '../../bench/results');
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
	fs.writeFileSync(file, JSON.stringify(rows, null, 2));
	console.log(`\nrésultats : ${file}`);
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
