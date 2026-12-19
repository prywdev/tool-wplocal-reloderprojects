/**
 * Respaldos en el disco.
 *
 *   <raíz>\.local-respaldos.json             ← marcador (identifica el disco aunque cambie la letra)
 *   <raíz>\<carpeta-del-sitio>\actual.zip    ← versión nueva   (+ actual.json)
 *   <raíz>\<carpeta-del-sitio>\anterior.zip  ← versión anterior (+ anterior.json)
 *
 * Cada .zip tiene el mismo formato que "Export" de Local (app/public, app/sql/local.sql, conf,
 * local-site.json), así que también se puede importar arrastrándolo a Local sin este addon.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import yauzl from 'yauzl';
import type { BackupInfo } from '../shared/types';
import type { SiteFile } from './fingerprint';
import { exists, fsp, hostname, isDir, readJson, writeJsonAtomic } from './fsutil';

export const ROOT_MARKER = '.local-respaldos.json';
export const VERSIONS = ['actual', 'anterior'] as const;
export type VersionName = (typeof VERSIONS)[number];

/** Extensiones ya comprimidas: se guardan tal cual (recomprimirlas no ahorra y es lento). */
const STORE_EXT = new Set(
	'jpg jpeg png gif webp avif heic ico mp4 m4v mov webm mkv avi mp3 m4a ogg oga wav flac aac zip gz tgz bz2 xz 7z rar woff woff2 pdf psd'
		.split(' ')
		.map((e) => `.${e}`),
);

export function isPrecompressed(file: string): boolean {
	return STORE_EXT.has(path.extname(file).toLowerCase());
}

/* ------------------------------------------------------------ raíz de respaldos */

export interface BackupRoot {
	version: 1;
	libraryId: string;
	name: string;
	createdAt: string;
	createdOn: string;
	root: string;
}

export async function readBackupRoot(root: string): Promise<BackupRoot | null> {
	const m = await readJson<Omit<BackupRoot, 'root'>>(path.join(root, ROOT_MARKER));
	if (!m?.libraryId) return null;
	return { ...m, root };
}

export async function createBackupRoot(root: string, name: string): Promise<BackupRoot> {
	const existing = await readBackupRoot(root);
	if (existing) return existing;
	await fsp.mkdir(root, { recursive: true });
	const marker = {
		version: 1 as const,
		libraryId: crypto.randomBytes(8).toString('hex'),
		name,
		createdAt: new Date().toISOString(),
		createdOn: hostname(),
	};
	await writeJsonAtomic(path.join(root, ROOT_MARKER), marker);
	return { ...marker, root };
}

export interface BackupSiteDir {
	dir: string;
	actual: BackupInfo | null;
	anterior: BackupInfo | null;
}

export async function readBackupInfo(dir: string, v: VersionName): Promise<BackupInfo | null> {
	if (!(await exists(path.join(dir, `${v}.zip`)))) return null;
	return readJson<BackupInfo>(path.join(dir, `${v}.json`));
}

export async function listBackupSites(root: string): Promise<BackupSiteDir[]> {
	const out: BackupSiteDir[] = [];
	let names: string[] = [];
	try {
		names = await fsp.readdir(root);
	} catch {
		return out;
	}
	for (const n of names.sort()) {
		if (n.startsWith('.') || n.startsWith('$')) continue;
		const dir = path.join(root, n);
		if (!(await isDir(dir))) continue;
		const actual = await readBackupInfo(dir, 'actual');
		const anterior = await readBackupInfo(dir, 'anterior');
		if (actual || anterior) out.push({ dir, actual, anterior });
	}
	return out;
}

/** Carpeta del respaldo de un sitio: la que ya lo tiene, o una nueva con el nombre de su carpeta. */
export async function backupDirFor(root: string, siteId: string, folder: string): Promise<string> {
	for (const b of await listBackupSites(root)) {
		if ((b.actual ?? b.anterior)?.siteId === siteId) return b.dir;
	}
	let dir = path.join(root, folder);
	const other = (await readBackupInfo(dir, 'actual')) ?? (await readBackupInfo(dir, 'anterior'));
	if (other && other.siteId !== siteId) dir = path.join(root, `${folder}-${siteId}`);
	return dir;
}

/* ------------------------------------------------------------ crear ZIP */

/** Propiedades de Local que dependen del PC y no deben viajar en el respaldo. */
const RUNTIME_KEYS = [
	'ports',
	'status',
	'url',
	'host',
	'longPath',
	'paths',
	'localVersion',
	'hostConnections',
	'workspace',
];

// biome-ignore lint/suspicious/noExplicitAny: SiteJSON de Local
export function portableSiteJson(json: Record<string, any>): Record<string, any> {
	const out = { ...json };
	for (const k of RUNTIME_KEYS) delete out[k];
	if (out.services && typeof out.services === 'object') {
		const services: Record<string, unknown> = {};
		for (const [role, svc] of Object.entries(out.services)) {
			if (svc && typeof svc === 'object') {
				const { ports: _ports, ...rest } = svc as Record<string, unknown>;
				services[role] = rest;
			}
		}
		out.services = services;
	}
	return out;
}

export interface ArchiveProgress {
	files: number;
	totalFiles: number;
	bytes: number;
	totalBytes: number;
}

export interface CreateArchiveOpts {
	dest: string;
	files: SiteFile[];
	sqlFile: string;
	// biome-ignore lint/suspicious/noExplicitAny: SiteJSON de Local
	siteJson: Record<string, any>;
	info: BackupInfo;
	onProgress?: (p: ArchiveProgress) => void;
}

/** Crea el ZIP. Devuelve el número de entradas escritas. */
export async function createSiteArchive(o: CreateArchiveOpts): Promise<number> {
	await fsp.mkdir(path.dirname(o.dest), { recursive: true });
	const sqlSize = (await fsp.stat(o.sqlFile)).size;
	const totalFiles = o.files.length + 3;
	const totalBytes = o.files.reduce((s, f) => s + f.size, 0) + sqlSize;

	const out = fs.createWriteStream(o.dest);
	const archive = archiver('zip', { zlib: { level: 9 }, forceLocalTime: true });
	const done = new Promise<void>((resolve, reject) => {
		out.on('close', () => resolve());
		out.on('error', reject);
		archive.on('error', reject);
		archive.on('warning', (e: Error & { code?: string }) => {
			if (e.code !== 'ENOENT') reject(e);
		});
	});
	let last = 0;
	archive.on('progress', (p) => {
		const now = Date.now();
		if (o.onProgress && now - last > 300) {
			last = now;
			o.onProgress({
				files: p.entries.processed,
				totalFiles,
				bytes: p.fs.processedBytes,
				totalBytes,
			});
		}
	});
	archive.pipe(out);

	for (const f of o.files) {
		const entry: archiver.ZipEntryData = { name: f.rel, store: isPrecompressed(f.rel) };
		archive.file(f.abs, entry);
	}
	archive.file(o.sqlFile, { name: 'app/sql/local.sql' });
	archive.append(JSON.stringify(o.siteJson), { name: 'local-site.json' });
	archive.append(JSON.stringify(o.info, null, '\t'), { name: 'local-backup.json' });
	await archive.finalize();
	await done;
	o.onProgress?.({ files: totalFiles, totalFiles, bytes: totalBytes, totalBytes });
	return totalFiles;
}

/* ------------------------------------------------------------ leer ZIP */

function openZip(file: string): Promise<yauzl.ZipFile> {
	return new Promise((resolve, reject) =>
		yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) =>
			err || !zip ? reject(err ?? new Error('ZIP inválido')) : resolve(zip),
		),
	);
}

/** Recorre las entradas del ZIP; `onEntry` decide qué hacer con cada una. */
async function walkZip(
	file: string,
	onEntry: (entry: yauzl.Entry, zip: yauzl.ZipFile) => Promise<void>,
): Promise<void> {
	const zip = await openZip(file);
	try {
		await new Promise<void>((resolve, reject) => {
			zip.on('entry', (entry: yauzl.Entry) => {
				onEntry(entry, zip).then(
					() => zip.readEntry(),
					(e) => reject(e),
				);
			});
			zip.on('end', () => resolve());
			zip.on('error', reject);
			zip.readEntry();
		});
	} finally {
		zip.close();
	}
}

function readEntryBuffer(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
	return new Promise((resolve, reject) =>
		zip.openReadStream(entry, (err, rs) => {
			if (err || !rs) return reject(err);
			const chunks: Buffer[] = [];
			rs.on('data', (c: Buffer) => chunks.push(c));
			rs.on('end', () => resolve(Buffer.concat(chunks)));
			rs.on('error', reject);
		}),
	);
}

/** Lee el índice del ZIP: nº de entradas y si trae los archivos que necesita Local. */
export async function inspectZip(
	file: string,
	// biome-ignore lint/suspicious/noExplicitAny: SiteJSON de Local
): Promise<{ entries: number; siteJson: Record<string, any> | null; info: BackupInfo | null }> {
	let entries = 0;
	// biome-ignore lint/suspicious/noExplicitAny: SiteJSON de Local
	let siteJson: Record<string, any> | null = null;
	let info: BackupInfo | null = null;
	let hasSql = false;
	await walkZip(file, async (entry, zip) => {
		entries++;
		if (entry.fileName === 'local-site.json' || entry.fileName === 'pressmatic-site.json') {
			siteJson = JSON.parse((await readEntryBuffer(zip, entry)).toString('utf8'));
		} else if (entry.fileName === 'local-backup.json') {
			info = JSON.parse((await readEntryBuffer(zip, entry)).toString('utf8'));
		} else if (/^app\/sql\/.+\.sql$/i.test(entry.fileName)) {
			hasSql = true;
		}
	});
	if (!siteJson)
		throw new Error('El ZIP no es un sitio exportado de Local (falta local-site.json).');
	if (!hasSql) throw new Error('El ZIP no trae base de datos (app/sql/*.sql).');
	return { entries, siteJson, info };
}

/** Comprueba un ZIP recién creado. */
export async function verifyZip(file: string, expectedEntries: number): Promise<void> {
	const r = await inspectZip(file);
	if (r.entries !== expectedEntries) {
		throw new Error(
			`El respaldo quedó incompleto (${r.entries} de ${expectedEntries} entradas). No se guardó.`,
		);
	}
}

/**
 * Extrae el ZIP en `destDir` (conservando fechas). Omite `skip`.
 * yauzl rechaza rutas absolutas o con "..", así que nada sale de `destDir`.
 */
export async function extractZip(
	file: string,
	destDir: string,
	opts: { skip?: string[]; onProgress?: (done: number, total: number) => void } = {},
): Promise<void> {
	const skip = new Set(opts.skip ?? []);
	const zip0 = await openZip(file);
	const total = zip0.entryCount;
	zip0.close();
	let n = 0;
	let last = 0;
	const base = path.resolve(destDir);
	await fsp.mkdir(base, { recursive: true });
	await walkZip(file, async (entry, zip) => {
		n++;
		const name = entry.fileName;
		if (skip.has(name)) return;
		const target = path.resolve(base, name);
		if (target !== base && !target.startsWith(base + path.sep)) {
			throw new Error(`Ruta no válida en el ZIP: ${name}`);
		}
		if (name.endsWith('/')) {
			await fsp.mkdir(target, { recursive: true });
			return;
		}
		await fsp.mkdir(path.dirname(target), { recursive: true });
		const rs = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
			zip.openReadStream(entry, (err, s) => (err || !s ? reject(err) : resolve(s))),
		);
		await pipeline(rs, fs.createWriteStream(target));
		const d = entry.getLastModDate();
		await fsp.utimes(target, d, d).catch(() => undefined);
		const now = Date.now();
		if (opts.onProgress && now - last > 300) {
			last = now;
			opts.onProgress(n, total);
		}
	});
	opts.onProgress?.(total, total);
}

/* ------------------------------------------------------------ rotación */

/**
 * Guarda `partZip` como la versión actual: borra la anterior, la actual pasa a anterior y la nueva
 * a actual. Solo se llama con un ZIP ya verificado.
 */
export async function rotate(dir: string, partZip: string, info: BackupInfo): Promise<void> {
	const p = (v: string, ext: string) => path.join(dir, `${v}.${ext}`);
	if (await exists(p('actual', 'zip'))) {
		await fsp.rm(p('anterior', 'zip'), { force: true });
		await fsp.rm(p('anterior', 'json'), { force: true });
		await fsp.rename(p('actual', 'zip'), p('anterior', 'zip'));
		if (await exists(p('actual', 'json'))) {
			await fsp.rename(p('actual', 'json'), p('anterior', 'json'));
		}
	}
	await fsp.rename(partZip, p('actual', 'zip'));
	await writeJsonAtomic(p('actual', 'json'), info);
}

export function newVersionId(): string {
	return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}
