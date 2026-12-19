/**
 * Copia de carpetas con progreso y verificación (archivos + bytes).
 */
import path from 'node:path';
import { exists, fsp } from './fsutil';

export interface DirStats {
	files: number;
	bytes: number;
}

export type ExcludeFn = (relPath: string, isDirectory: boolean) => boolean;

export async function dirStats(dir: string, exclude?: ExcludeFn): Promise<DirStats> {
	const stats: DirStats = { files: 0, bytes: 0 };
	async function walk(abs: string, rel: string): Promise<void> {
		const entries = await fsp.readdir(abs, { withFileTypes: true });
		for (const e of entries) {
			const childRel = rel ? path.join(rel, e.name) : e.name;
			const childAbs = path.join(abs, e.name);
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) {
				if (exclude?.(childRel, true)) continue;
				await walk(childAbs, childRel);
			} else if (e.isFile()) {
				if (exclude?.(childRel, false)) continue;
				const st = await fsp.stat(childAbs);
				stats.files++;
				stats.bytes += st.size;
			}
		}
	}
	await walk(dir, '');
	return stats;
}

export interface CopyProgress {
	files: number;
	bytes: number;
	totalFiles: number;
	totalBytes: number;
	current: string;
}

/**
 * Copia `src` en `dest` (que no debe existir). Devuelve las estadísticas copiadas.
 * Los enlaces simbólicos dentro de `src` se omiten (Local no los usa en los sitios).
 */
export async function copyDir(
	src: string,
	dest: string,
	onProgress?: (p: CopyProgress) => void,
	exclude?: ExcludeFn,
): Promise<DirStats> {
	if (await exists(dest)) {
		throw new Error(`El destino ya existe: ${dest}`);
	}
	const total = await dirStats(src, exclude);
	const done: DirStats = { files: 0, bytes: 0 };
	let lastEmit = 0;

	async function walk(absSrc: string, absDest: string, rel: string): Promise<void> {
		await fsp.mkdir(absDest, { recursive: true });
		const entries = await fsp.readdir(absSrc, { withFileTypes: true });
		for (const e of entries) {
			const childRel = rel ? path.join(rel, e.name) : e.name;
			const s = path.join(absSrc, e.name);
			const d = path.join(absDest, e.name);
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) {
				if (exclude?.(childRel, true)) continue;
				await walk(s, d, childRel);
			} else if (e.isFile()) {
				if (exclude?.(childRel, false)) continue;
				await fsp.copyFile(s, d);
				const st = await fsp.stat(s);
				// conserva la fecha de modificación (útil para comparar local.sql)
				await fsp.utimes(d, st.atime, st.mtime).catch(() => undefined);
				done.files++;
				done.bytes += st.size;
				const now = Date.now();
				if (onProgress && now - lastEmit > 250) {
					lastEmit = now;
					onProgress({
						...done,
						totalFiles: total.files,
						totalBytes: total.bytes,
						current: childRel,
					});
				}
			}
		}
	}
	await walk(src, dest, '');
	onProgress?.({ ...done, totalFiles: total.files, totalBytes: total.bytes, current: '' });

	const copied = await dirStats(dest, exclude);
	if (copied.files !== total.files || copied.bytes !== total.bytes) {
		throw new Error(
			`La verificación de la copia falló (${copied.files}/${total.files} archivos, ${copied.bytes}/${total.bytes} bytes).`,
		);
	}
	return copied;
}

/**
 * Deja `dest` igual que `src`: copia lo nuevo o cambiado (tamaño o fecha) y borra lo que sobra.
 * Lo excluido no se copia ni se borra en `dest`. Devuelve cuántos archivos copió y borró.
 */
export async function mirrorDir(
	src: string,
	dest: string,
	onProgress?: (p: CopyProgress) => void,
	exclude?: ExcludeFn,
): Promise<{ copied: number; removed: number; bytes: number }> {
	const total = await dirStats(src, exclude);
	const res = { copied: 0, removed: 0, bytes: 0 };
	let seen = 0;
	let seenBytes = 0;
	let lastEmit = 0;

	async function walk(absSrc: string, absDest: string, rel: string): Promise<void> {
		await fsp.mkdir(absDest, { recursive: true });
		const srcEntries = await fsp.readdir(absSrc, { withFileTypes: true });
		const srcNames = new Set<string>();
		for (const e of srcEntries) {
			const childRel = rel ? path.join(rel, e.name) : e.name;
			const s = path.join(absSrc, e.name);
			const d = path.join(absDest, e.name);
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) {
				if (exclude?.(childRel, true)) continue;
				srcNames.add(e.name.toLowerCase());
				const dst = await fsp.lstat(d).catch(() => null);
				if (dst && !dst.isDirectory()) await fsp.rm(d, { force: true });
				await walk(s, d, childRel);
			} else if (e.isFile()) {
				if (exclude?.(childRel, false)) continue;
				srcNames.add(e.name.toLowerCase());
				const st = await fsp.stat(s);
				const dst = await fsp.lstat(d).catch(() => null);
				if (dst?.isDirectory()) await fsp.rm(d, { recursive: true, force: true });
				const same =
					dst?.isFile() && dst.size === st.size && Math.abs(dst.mtimeMs - st.mtimeMs) < 2000;
				if (!same) {
					await fsp.copyFile(s, d);
					await fsp.utimes(d, st.atime, st.mtime).catch(() => undefined);
					res.copied++;
					res.bytes += st.size;
				}
				seen++;
				seenBytes += st.size;
				const now = Date.now();
				if (onProgress && now - lastEmit > 250) {
					lastEmit = now;
					onProgress({
						files: seen,
						bytes: seenBytes,
						totalFiles: total.files,
						totalBytes: total.bytes,
						current: childRel,
					});
				}
			}
		}
		// borra lo que ya no está en el origen (sin tocar lo excluido)
		for (const e of await fsp.readdir(absDest, { withFileTypes: true })) {
			if (srcNames.has(e.name.toLowerCase())) continue;
			const childRel = rel ? path.join(rel, e.name) : e.name;
			if (exclude?.(childRel, e.isDirectory())) continue;
			const d = path.join(absDest, e.name);
			if (e.isSymbolicLink()) {
				await fsp.unlink(d).catch(() => undefined);
			} else {
				await fsp.rm(d, { recursive: true, force: true });
			}
			res.removed++;
		}
	}
	await walk(src, dest, '');
	onProgress?.({
		files: seen,
		bytes: seenBytes,
		totalFiles: total.files,
		totalBytes: total.bytes,
		current: '',
	});

	const after = await dirStats(dest, exclude);
	if (after.files !== total.files || after.bytes !== total.bytes) {
		throw new Error(
			`La verificación de la copia falló (${after.files}/${total.files} archivos, ${after.bytes}/${total.bytes} bytes).`,
		);
	}
	return res;
}

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let v = n / 1024;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v.toFixed(1)} ${units[i]}`;
}
