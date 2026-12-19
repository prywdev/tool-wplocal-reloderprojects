/**
 * Busca marcadores en todas las unidades (C:–Z:), en la raíz y un nivel por debajo.
 * Así el disco se encuentra aunque reciba otra letra en otro PC.
 */
import path from 'node:path';
import { fsp, isDir, readJson, withTimeout } from './fsutil';

export async function mountedDriveRoots(): Promise<string[]> {
	if (process.platform !== 'win32') {
		const out: string[] = [];
		for (const r of ['/Volumes', '/media', '/mnt']) {
			try {
				for (const n of await fsp.readdir(r)) out.push(path.join(r, n));
			} catch {
				/* no existe */
			}
		}
		return out;
	}
	const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
	const checks = await Promise.all(
		letters.map((l) =>
			withTimeout(isDir(`${l}:\\`), 1500, false).then((ok) => (ok ? `${l}:\\` : null)),
		),
	);
	return checks.filter((x): x is string => !!x);
}

type Reader<T> = (dir: string) => Promise<T | null>;

async function scanRoot<T>(root: string, read: Reader<T>): Promise<T[]> {
	const found: T[] = [];
	const direct = await withTimeout(read(root), 2000, null);
	if (direct) found.push(direct);
	const children = await withTimeout(
		fsp.readdir(root).catch(() => [] as string[]),
		3000,
		[] as string[],
	);
	for (const name of children) {
		if (name.startsWith('$') || name === 'System Volume Information' || name === 'Windows')
			continue;
		const r = await withTimeout(read(path.join(root, name)), 1500, null);
		if (r) found.push(r);
	}
	return found;
}

export async function findMarked<T>(read: Reader<T>, roots?: string[]): Promise<T[]> {
	const drives = roots ?? (await mountedDriveRoots());
	const all = await Promise.all(drives.map((r) => scanRoot(r, read).catch(() => [] as T[])));
	return all.flat();
}

/** Biblioteca de la v1 (sitios que vivían en el disco). Solo se usa para la transición. */
export interface LegacyLibrary {
	libraryId: string;
	name: string;
	root: string;
}

export async function readLegacyLibrary(root: string): Promise<LegacyLibrary | null> {
	const m = await readJson<{ libraryId?: string; name?: string }>(
		path.join(root, '.local-portable', 'library.json'),
	);
	if (!m?.libraryId) return null;
	return { libraryId: m.libraryId, name: m.name ?? path.basename(root), root };
}
