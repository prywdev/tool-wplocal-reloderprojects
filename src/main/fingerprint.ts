/**
 * Lista de archivos de un sitio (con exclusiones) y huellas para saber si un sitio cambió:
 *  - filesFp: hash de "ruta|tamaño|fecha" de todos los archivos que entran en el respaldo.
 *  - dbHash: hash del volcado SQL normalizado (sin la fecha del volcado ni datos efímeros
 *    como transients o cron, para que solo visitar el sitio no cuente como un cambio).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fsp } from './fsutil';

/** Siempre excluidos: no son parte del sitio o el respaldo los genera de nuevo. */
export const FORCED_EXCLUDES = [
	'app/sql/**', // la BD entra como un local.sql fresco
	'app/database/**', // datos de MySQL de la v1 (BD en el disco)
	'.local-portable-site.json',
	'local-site.json',
	'local-backup.json',
	'logs/**',
];

function globToRegex(glob: string): RegExp {
	let re = '';
	const g = glob.replace(/\\/g, '/').replace(/^\/+/, '');
	for (let i = 0; i < g.length; i++) {
		const c = g[i];
		if (c === '*') {
			if (g[i + 1] === '*') {
				const slash = g[i + 2] === '/';
				re += slash ? '(?:.*/)?' : '.*';
				i += slash ? 2 : 1;
			} else {
				re += '[^/]*';
			}
		} else if (c === '?') {
			re += '[^/]';
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}
	return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

export type Matcher = (rel: string, isDir: boolean) => boolean;

/** Crea un filtro de exclusión. `rel` usa "/" y es relativo a la carpeta del sitio. */
export function makeExcluder(patterns: string[]): Matcher {
	const res = [...FORCED_EXCLUDES, ...patterns]
		.map((p) => p.trim())
		.filter(Boolean)
		.map(globToRegex);
	return (rel, isDir) => {
		const r = rel.replace(/\\/g, '/');
		// una carpeta se excluye si "carpeta/" coincide (p. ej. con "cache/**")
		return res.some((x) => x.test(r) || (isDir && x.test(`${r}/`)));
	};
}

export interface SiteFile {
	rel: string; // con "/"
	abs: string;
	size: number;
	mtimeMs: number;
}

/** Recorre la carpeta del sitio aplicando exclusiones. Omite enlaces simbólicos. */
export async function listSiteFiles(siteDir: string, exclude: Matcher): Promise<SiteFile[]> {
	const out: SiteFile[] = [];
	async function walk(abs: string, rel: string): Promise<void> {
		let entries: fs.Dirent[];
		try {
			entries = await fsp.readdir(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const childRel = rel ? `${rel}/${e.name}` : e.name;
			const childAbs = path.join(abs, e.name);
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) {
				if (!exclude(childRel, true)) await walk(childAbs, childRel);
			} else if (e.isFile() && !exclude(childRel, false)) {
				try {
					const st = await fsp.stat(childAbs);
					out.push({ rel: childRel, abs: childAbs, size: st.size, mtimeMs: st.mtimeMs });
				} catch {
					/* desapareció mientras se recorría */
				}
			}
		}
	}
	await walk(siteDir, '');
	out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
	return out;
}

/** Huella de la lista de archivos. La fecha va en pasos de 2 s (precisión de ZIP). */
export function filesFingerprint(files: SiteFile[]): string {
	const h = crypto.createHash('sha1');
	for (const f of files) {
		h.update(`${f.rel.toLowerCase()}|${f.size}|${Math.floor(f.mtimeMs / 2000)}\n`);
	}
	return h.digest('hex');
}

/** Opciones de WordPress que cambian solas al visitar el sitio. */
const VOLATILE_OPTION = /^'(_site_transient_|_transient_|cron'|action_scheduler_lock|doing_cron)/;
/** Tablas que cambian solas (sesiones, logs, colas). */
const VOLATILE_TABLE =
	/(_wc_sessions|_woocommerce_sessions|_actionscheduler_logs|_wfhits|_wflivetraffichuman|_wflogins|_wfls_role_counts|_redirection_404|_statistics_|_litespeed_)/i;

/**
 * Normaliza una línea de un volcado de mysqldump (Local usa --extended-insert=FALSE: una fila por línea).
 * Devuelve null si la línea no debe contar para la huella.
 */
export function normalizeSqlLine(line: string): string | null {
	if (line.startsWith('-- ')) return null; // comentarios con fecha, host, versión
	if (line.startsWith('/*!') && line.endsWith('*/;')) return null; // SET de sesión
	if (line.startsWith('INSERT INTO `')) {
		const end = line.indexOf('`', 13);
		const table = line.slice(13, end);
		if (VOLATILE_TABLE.test(table)) return null;
		if (/_options$/.test(table)) {
			// INSERT INTO `wp_options` VALUES (id,'option_name',...)
			const m = /^INSERT INTO `[^`]+` VALUES \(\d+,('.*)$/.exec(line);
			if (m && VOLATILE_OPTION.test(m[1])) return null;
		}
	}
	// AUTO_INCREMENT cambia con filas efímeras borradas
	return line.replace(/ AUTO_INCREMENT=\d+/, '');
}

/** Hash del volcado SQL normalizado. */
export async function sqlHash(file: string): Promise<string> {
	const h = crypto.createHash('sha1');
	const rl = readline.createInterface({
		input: fs.createReadStream(file, { encoding: 'utf8' }),
		crlfDelay: Number.POSITIVE_INFINITY,
	});
	for await (const line of rl) {
		const n = normalizeSqlLine(line);
		if (n !== null && n !== '') h.update(`${n}\n`);
	}
	return h.digest('hex');
}
