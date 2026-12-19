/**
 * Manejo seguro de "directory junctions" de Windows (en macOS/Linux se usa un symlink normal).
 *
 * Regla de oro: un junction se quita con unlink/rmdir NO recursivo, así el destino
 * (la base de datos en el disco portable) nunca se toca.
 */
import path from 'node:path';
import { fsp, samePath } from './fsutil';

export async function isLink(p: string): Promise<boolean> {
	try {
		return (await fsp.lstat(p)).isSymbolicLink();
	} catch {
		return false;
	}
}

export async function linkTarget(p: string): Promise<string | null> {
	try {
		return await fsp.readlink(p);
	} catch {
		return null;
	}
}

export async function createJunction(target: string, link: string): Promise<void> {
	await fsp.mkdir(path.dirname(link), { recursive: true });
	await fsp.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
	const t = await linkTarget(link);
	if (!t || !samePath(t, target)) {
		throw new Error(`No se pudo verificar el enlace ${link} → ${target}`);
	}
}

/** Quita el enlace sin seguirlo. Lanza error si `link` no es un enlace. */
export async function removeJunction(link: string): Promise<void> {
	if (!(await isLink(link))) {
		throw new Error(
			`Se esperaba un enlace en ${link}, pero es una carpeta real. No se borra nada.`,
		);
	}
	try {
		await fsp.unlink(link);
	} catch {
		await fsp.rmdir(link); // nunca recursive
	}
}
