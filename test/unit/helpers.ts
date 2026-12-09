import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Path of the fake `claude` binary (tests run from out/test/unit). */
export const FAKE_CLAUDE = path.resolve(__dirname, '../../../test/fixtures/fake-claude.mjs');

export interface FakeRule {
	match: string;
	answer: string;
	delayMs?: number;
	tokenMs?: number;
}

/** Temporary directory with a rules file and a log file for the fake binary. */
export class FakeEnv {
	readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'souffleur-test-'));
	readonly rulesFile = path.join(this.dir, 'rules.json');
	readonly logFile = path.join(this.dir, 'log.jsonl');

	constructor(rules: FakeRule[] = []) {
		this.setRules(rules);
	}

	setRules(rules: FakeRule[]): void {
		fs.writeFileSync(this.rulesFile, JSON.stringify(rules));
	}

	get env(): NodeJS.ProcessEnv {
		return { FAKE_CLAUDE_RULES: this.rulesFile, FAKE_CLAUDE_LOG: this.logFile };
	}

	/** Messages received by the fake on stdin. */
	received(): any[] {
		if (!fs.existsSync(this.logFile)) { return []; }
		return fs.readFileSync(this.logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
	}

	userContents(): string[] {
		return this.received().filter(m => m.type === 'user').map(m => m.message.content);
	}

	cleanup(): void {
		fs.rmSync(this.dir, { recursive: true, force: true });
	}
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
