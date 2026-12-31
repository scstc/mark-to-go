import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { MarkToGoError } from './i18n';
import type { Resource } from './share';

export async function vaultResource(base: string, path: string, strict = false): Promise<Resource | null> {
	let absolute: string;
	let root: string;
	try {
		root = await realpath(base);
		absolute = await realpath(resolve(root, path));
	} catch {
		return null;
	}
	const within = relative(root, absolute);
	if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within) ||
		(strict && within.split(sep).join('/') !== path)) throw new MarkToGoError('outsideVault');
	return { key: path, path: absolute };
}
