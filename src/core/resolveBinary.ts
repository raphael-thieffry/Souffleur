import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function isExecutable(file: string): boolean {
	try {
		fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function expandHome(p: string): string {
	return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * Finds the `claude` binary. VS Code launched from a desktop menu often has a
 * shorter PATH than a login shell, so the usual install locations are checked
 * too (native installer: ~/.local/bin; older local installs: ~/.claude/local).
 */
export function resolveClaudeBinary(configured: string | undefined, envPath = process.env.PATH ?? ''): string | undefined {
	if (configured && configured.trim() !== '') {
		const p = expandHome(configured.trim());
		return isExecutable(p) ? p : undefined;
	}
	const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
	const home = os.homedir();
	const dirs = [
		...envPath.split(path.delimiter).filter(Boolean),
		path.join(home, '.local', 'bin'),
		path.join(home, '.claude', 'local'),
		path.join(home, '.npm-global', 'bin'),
		'/usr/local/bin',
		'/opt/homebrew/bin',
	];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (isExecutable(candidate)) { return candidate; }
		}
	}
	return undefined;
}
