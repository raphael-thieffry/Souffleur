/**
 * Runs the integration suite inside a real VS Code instance.
 *
 * Isolation: a throwaway --user-data-dir and --extensions-dir under the OS
 * temp directory (deleted afterwards), other extensions disabled. The user's
 * own VS Code profile is never touched.
 *
 *   VSCODE_EXECUTABLE=/usr/share/code/code  reuse an installed VS Code instead
 *                                           of downloading one into .vscode-test
 *   SOUFFLEUR_E2E_REAL=1                    also run one completion through the
 *                                           real `claude` binary (uses quota)
 *   SOUFFLEUR_EXTENSION_PATH=<dir>          test another build, e.g. the `extension/`
 *                                           folder of an unzipped .vsix
 *
 * On a machine without a display, run it under `xvfb-run -a`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
	const root = path.resolve(__dirname, '../../..');
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'souffleur-vscode-'));
	const rules = path.join(tmp, 'rules.json');
	const log = path.join(tmp, 'fake-claude.jsonl');
	fs.writeFileSync(rules, '[]');
	try {
		await runTests({
			vscodeExecutablePath: process.env.VSCODE_EXECUTABLE || undefined,
			extensionDevelopmentPath: process.env.SOUFFLEUR_EXTENSION_PATH || root,
			extensionTestsPath: path.resolve(__dirname, 'suite'),
			launchArgs: [
				`--user-data-dir=${path.join(tmp, 'user-data')}`,
				`--extensions-dir=${path.join(tmp, 'extensions')}`,
				'--disable-extensions',
				'--disable-workspace-trust',
				'--skip-welcome',
				'--skip-release-notes',
				'--disable-gpu',
			],
			extensionTestsEnv: {
				SOUFFLEUR_FAKE_CLAUDE: path.join(root, 'test/fixtures/fake-claude.mjs'),
				FAKE_CLAUDE_RULES: rules,
				FAKE_CLAUDE_LOG: log,
				SOUFFLEUR_E2E_REAL: process.env.SOUFFLEUR_E2E_REAL ?? '',
				...(process.env.SOUFFLEUR_REAL_CLAUDE ? { SOUFFLEUR_REAL_CLAUDE: process.env.SOUFFLEUR_REAL_CLAUDE } : {}),
			},
		});
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
