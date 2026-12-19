import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const fsp = fs.promises;

export async function exists(p: string): Promise<boolean> {
	try {
		await fsp.access(p);
		return true;
	} catch {
		return false;
	}
}

export async function isDir(p: string): Promise<boolean> {
	try {
		return (await fsp.stat(p)).isDirectory();
	} catch {
		return false;
	}
}

export async function mtimeIso(p: string): Promise<string | null> {
	try {
		return (await fsp.stat(p)).mtime.toISOString();
	} catch {
		return null;
	}
}

export async function readJson<T>(p: string): Promise<T | null> {
	try {
		return JSON.parse(await fsp.readFile(p, 'utf8')) as T;
	} catch {
		return null;
	}
}

/** Escribe JSON de forma atómica (archivo temporal + rename). */
export async function writeJsonAtomic(p: string, data: unknown): Promise<void> {
	await fsp.mkdir(path.dirname(p), { recursive: true });
	const tmp = `${p}.tmp-${process.pid}`;
	await fsp.writeFile(tmp, JSON.stringify(data, null, '\t'), 'utf8');
	await fsp.rename(tmp, p);
}

/** Marca de tiempo apta para nombres de carpeta: 2026-12-18_2235 */
export function stamp(d = new Date()): string {
	const z = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

export function hostname(): string {
	return os.hostname();
}

/** Normaliza una ruta para comparar (Windows no distingue mayúsculas, acepta / y \). */
export function normPath(p: string): string {
	let n = path.resolve(p.replace(/\//g, path.sep));
	if (process.platform === 'win32') n = n.toLowerCase();
	return n.replace(/[\\/]+$/, '');
}

export function samePath(a: string, b: string): boolean {
	return normPath(a) === normPath(b);
}

/** ¿`child` está dentro de `parent` (o es igual)? */
export function isInside(child: string, parent: string): boolean {
	const c = normPath(child);
	const p = normPath(parent);
	return c === p || c.startsWith(p + path.sep);
}

export function driveOf(p: string): string {
	const m = /^([a-zA-Z]):/.exec(p);
	return m ? `${m[1].toUpperCase()}:` : path.parse(p).root;
}

/** Promesa con límite de tiempo (para unidades lentas o desconectadas). */
export function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
	return new Promise((resolve) => {
		const t = setTimeout(() => resolve(fallback), ms);
		promise.then(
			(v) => {
				clearTimeout(t);
				resolve(v);
			},
			() => {
				clearTimeout(t);
				resolve(fallback);
			},
		);
	});
}

export function errorMessage(e: unknown): string {
	if (e instanceof Error) return e.message;
	return String(e);
}
