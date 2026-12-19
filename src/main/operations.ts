/**
 * Operaciones v2: respaldar, comparar, restaurar y bajar sitios usando el disco de respaldos,
 * y regresar a este PC los sitios que la v1 dejó viviendo en el disco.
 */
import os from 'node:os';
import path from 'node:path';
import type { BackupInfo } from '../shared/types';
import {
	type BackupSiteDir,
	type VersionName,
	backupDirFor,
	createSiteArchive,
	extractZip,
	inspectZip,
	newVersionId,
	portableSiteJson,
	readBackupInfo,
	rotate,
	verifyZip,
} from './archive';
import { type CompareResult, classify } from './compare';
import { type ExcludeFn, copyDir, formatBytes, mirrorDir } from './copy';
import {
	type SiteFile,
	filesFingerprint,
	listSiteFiles,
	makeExcluder,
	sqlHash,
} from './fingerprint';
import { errorMessage, exists, fsp, hostname, isDir, samePath, stamp } from './fsutil';
import { createJunction, isLink, linkTarget, removeJunction } from './junction';
import {
	type AnySite,
	checkDatabase,
	cradle,
	defaultGroupId,
	dumpDatabase,
	fixSiteUrls,
	getSite,
	getSites,
	importSqlFiles,
	isRunning,
	logger,
	mysqlDataDir,
	provisionSafely,
	removeFromLocal,
	siteJson,
	sitePath,
	startSite,
	stopSite,
} from './localApi';
import type { PortableState } from './state';
import { fixWpConfig } from './wpconfig';

export const PRE_RESTORE = '.antes-restaurar-';
export const RETURNED = '.regresado-';
export const FAILED = '.fallido-';
const ZIP_META = ['local-site.json', 'local-backup.json', 'pressmatic-site.json'];

export interface OpContext {
	state: PortableState;
	progress: (label: string, detail?: string, percent?: number | null) => void;
	warn: (title: string, message: string) => void;
	/** manda a la papelera (o borra si no se puede) */
	trash: (p: string) => Promise<void>;
}

function pct(a: number, b: number): number | null {
	return b > 0 ? Math.min(100, Math.round((a / b) * 100)) : null;
}

// biome-ignore lint/suspicious/noExplicitAny: SiteJSON de Local
function versionsOf(json: Record<string, any>): { php: string | null; mysql: string | null } {
	let php: string | null = json.phpVersion ?? null;
	let mysql: string | null = json.mysqlVersion ? `mysql-${json.mysqlVersion}` : null;
	for (const [key, svc] of Object.entries<Record<string, string>>(json.services ?? {})) {
		if (!svc || typeof svc !== 'object') continue;
		if (svc.role === 'php' || key === 'php') php = svc.version ?? php;
		if (svc.role === 'db' || key === 'mysql' || key === 'mariadb') {
			mysql = `${svc.name ?? key}-${svc.version}`;
		}
	}
	return { php, mysql };
}

export function excluder(ctx: OpContext) {
	return makeExcluder(ctx.state.settings.excludes);
}

async function hasPublic(dir: string): Promise<boolean> {
	return isDir(path.join(dir, 'app', 'public'));
}

/* ------------------------------------------------------------ huella local */

/** Archivo SQL con la BD actual del sitio. `temp` = hay que borrarlo después. */
async function currentSql(site: AnySite): Promise<{ file: string; temp: boolean }> {
	const tmp = path.join(os.tmpdir(), `lps-${site.id}-${Date.now()}.sql`);
	if (isRunning(site)) {
		await dumpDatabase(site, tmp);
		return { file: tmp, temp: true };
	}
	// detenido: Local vuelca la BD en app\sql\local.sql al detener el sitio
	const local = path.join(sitePath(site), 'app', 'sql', 'local.sql');
	if (await exists(local)) return { file: local, temp: false };
	await startSite(site);
	try {
		await dumpDatabase(site, tmp);
	} finally {
		await stopSite(site, false).catch(() => undefined);
	}
	return { file: tmp, temp: true };
}

export interface LocalPrint {
	files: SiteFile[];
	filesFp: string;
	dbHash: string;
}

export async function localPrint(ctx: OpContext, site: AnySite): Promise<LocalPrint> {
	const files = await listSiteFiles(sitePath(site), excluder(ctx));
	const sql = await currentSql(site);
	try {
		return { files, filesFp: filesFingerprint(files), dbHash: await sqlHash(sql.file) };
	} finally {
		if (sql.temp) await fsp.rm(sql.file, { force: true }).catch(() => undefined);
	}
}

/* ------------------------------------------------------------ comparar */

export async function compareSite(
	ctx: OpContext,
	site: AnySite,
	backup: BackupSiteDir | null,
): Promise<CompareResult> {
	const dir = sitePath(site);
	if (!(await exists(dir)) || !(await hasPublic(dir))) {
		return { status: 'damaged', suggested: 'skip', note: `No existe ${dir}\\app\\public.` };
	}
	if (!backup?.actual) return { status: 'no-backup', suggested: 'backup' };
	const print = await localPrint(ctx, site);
	const r = classify(print, backup.actual, ctx.state.synced[site.id]);
	if (r.status === 'same') {
		ctx.state.setSynced(site.id, {
			versionId: backup.actual.versionId,
			filesFp: print.filesFp,
			dbHash: print.dbHash,
		});
	}
	return r;
}

/* ------------------------------------------------------------ respaldar */

export async function backupSite(
	ctx: OpContext,
	site: AnySite,
	root: string,
): Promise<{ info: BackupInfo; dir: string }> {
	const name = site.name;
	const label = `Respaldando ${name}`;
	const dir = sitePath(site);
	if (!(await hasPublic(dir))) throw new Error(`"${name}": no existe ${dir}\\app\\public.`);

	ctx.progress(label, 'Revisando archivos…');
	const files = await listSiteFiles(dir, excluder(ctx));
	ctx.progress(label, 'Guardando la base de datos…');
	const sql = await currentSql(site);
	const bdir = await backupDirFor(root, site.id, path.basename(dir));
	const part = path.join(bdir, 'nuevo.zip.part');
	try {
		const prev = await readBackupInfo(bdir, 'actual');
		const json = siteJson(site);
		const bytes = files.reduce((s, f) => s + f.size, 0);
		const info: BackupInfo = {
			format: 1,
			versionId: newVersionId(),
			basedOn: prev?.versionId ?? null,
			siteId: site.id,
			name,
			domain: site.domain,
			folder: path.basename(dir),
			createdAt: new Date().toISOString(),
			host: hostname(),
			filesFp: filesFingerprint(files),
			dbHash: await sqlHash(sql.file),
			files: files.length,
			bytes,
			zipBytes: 0,
			...versionsOf(json),
		};
		await fsp.rm(part, { force: true });
		const entries = await createSiteArchive({
			dest: part,
			files,
			sqlFile: sql.file,
			siteJson: json,
			info,
			onProgress: (p) =>
				ctx.progress(
					label,
					`Comprimiendo ${p.files}/${p.totalFiles} archivos (${formatBytes(p.bytes)} de ${formatBytes(p.totalBytes)})`,
					pct(p.bytes, p.totalBytes),
				),
		});
		ctx.progress(label, 'Verificando el respaldo…');
		await verifyZip(part, entries);
		info.zipBytes = (await fsp.stat(part)).size;
		await rotate(bdir, part, info);
		ctx.state.setSynced(site.id, {
			versionId: info.versionId,
			filesFp: info.filesFp,
			dbHash: info.dbHash,
		});
		await ctx.state.save();
		return { info, dir: bdir };
	} catch (e) {
		await fsp.rm(part, { force: true }).catch(() => undefined);
		const msg = errorMessage(e);
		throw new Error(
			/ENOSPC/.test(msg)
				? `No hay espacio en el disco para respaldar "${name}".`
				: `No se pudo respaldar "${name}": ${msg}`,
		);
	} finally {
		if (sql.temp) await fsp.rm(sql.file, { force: true }).catch(() => undefined);
	}
}

/* ------------------------------------------------------------ restaurar */

/** Copia solo la estructura de carpetas de `src` en `dest` (para logs/). */
async function copyDirTree(src: string, dest: string): Promise<void> {
	if (!(await isDir(src))) return;
	await fsp.mkdir(dest, { recursive: true });
	for (const e of await fsp.readdir(src, { withFileTypes: true })) {
		if (e.isDirectory()) await copyDirTree(path.join(src, e.name), path.join(dest, e.name));
	}
}

/** Borra las carpetas "antes de restaurar" anteriores de este sitio: solo se guarda una. */
async function dropOldPreRestore(ctx: OpContext, dir: string): Promise<void> {
	const prefix = `${path.basename(dir)}${PRE_RESTORE}`.toLowerCase();
	for (const p of [...ctx.state.leftovers]) {
		if (
			samePath(path.dirname(p), path.dirname(dir)) &&
			path.basename(p).toLowerCase().startsWith(prefix)
		) {
			if (await exists(p)) await ctx.trash(p);
			ctx.state.removeLeftover(p);
		}
	}
}

/**
 * Reemplaza el sitio de este PC por una versión del respaldo.
 * La carpeta actual se conserva como <sitio>.antes-restaurar-<fecha> (con su local.sql recién guardado).
 */
export async function restoreSite(
	ctx: OpContext,
	site: AnySite,
	bdir: string,
	version: VersionName,
): Promise<{ tables: number; warnings: string[] }> {
	const zip = path.join(bdir, `${version}.zip`);
	const info = await readBackupInfo(bdir, version);
	if (!info) throw new Error(`No hay versión "${version}" en ${bdir}.`);
	if (info.siteId !== site.id) throw new Error('Ese respaldo es de otro sitio.');
	const name = site.name;
	const label = `Restaurando ${name}`;
	const dir = sitePath(site);
	if (await isLink(mysqlDataDir(site))) {
		throw new Error(`"${name}" todavía vive en el disco. Primero usa "Regresar a este PC".`);
	}
	ctx.progress(label, 'Comprobando el respaldo…');
	await inspectZip(zip);

	const wasRunning = isRunning(site);
	if (wasRunning) {
		ctx.progress(label, 'Deteniendo el sitio y guardando su base de datos…');
		await stopSite(site, true);
	}
	await dropOldPreRestore(ctx, dir);
	const prev = `${dir}${PRE_RESTORE}${stamp()}`;
	try {
		await fsp.rename(dir, prev);
	} catch (e) {
		if (wasRunning) await startSite(site).catch(() => undefined);
		throw new Error(
			`No se pudo apartar la carpeta de "${name}" (¿hay archivos abiertos en un editor?): ${errorMessage(e)}`,
		);
	}

	let tables = 0;
	try {
		await extractZip(zip, dir, {
			skip: ZIP_META,
			onProgress: (n, t) => ctx.progress(label, `Extrayendo ${n}/${t} archivos…`, pct(n, t)),
		});
		await copyDirTree(path.join(prev, 'logs'), path.join(dir, 'logs'));
		await fixWpConfig(dir);
		ctx.progress(label, 'Importando la base de datos…');
		await startSite(site);
		await importSqlFiles(site, [path.join(dir, 'app', 'sql', 'local.sql')]);
		tables = await checkDatabase(site);
		ctx.progress(label, 'Ajustando la dirección del sitio a este PC…');
		await fixUrlsSafe(ctx, site);
		if (!wasRunning) await stopSite(site, false);
	} catch (e) {
		logger().error(`Revirtiendo restauración de ${site.id}: ${errorMessage(e)}`);
		await stopSite(site, false).catch(() => undefined);
		const failed = `${dir}${FAILED}${stamp()}`;
		await fsp.rename(dir, failed).catch(() => undefined);
		if (await exists(failed)) ctx.state.addLeftover(failed);
		await fsp.rename(prev, dir);
		// la BD pudo quedar a medias: vuelve a la que tenía (guardada al detener)
		const prevSql = path.join(dir, 'app', 'sql', 'local.sql');
		if (await exists(prevSql)) {
			try {
				await startSite(site);
				await importSqlFiles(site, [prevSql]);
				if (!wasRunning) await stopSite(site, false);
			} catch (e2) {
				ctx.warn(
					`Revisa la base de datos de ${name}`,
					`No se pudo volver a importar ${prevSql}: ${errorMessage(e2)}`,
				);
			}
		} else if (wasRunning) {
			await startSite(site).catch(() => undefined);
		}
		await ctx.state.save();
		throw new Error(`"${name}" no se restauró (quedó como estaba): ${errorMessage(e)}`);
	}
	ctx.state.addLeftover(prev);

	const files = await listSiteFiles(dir, excluder(ctx));
	ctx.state.setSynced(site.id, {
		versionId: info.versionId,
		filesFp: filesFingerprint(files),
		dbHash: await sqlHash(path.join(dir, 'app', 'sql', 'local.sql')),
	});
	await ctx.state.save();

	const warnings: string[] = [];
	const mine = versionsOf(siteJson(site));
	if (info.php && mine.php && info.php !== mine.php)
		warnings.push(`El respaldo se hizo con PHP ${info.php}; este sitio usa ${mine.php}.`);
	if (info.mysql && mine.mysql && info.mysql !== mine.mysql)
		warnings.push(`El respaldo se hizo con ${info.mysql}; este sitio usa ${mine.mysql}.`);
	return { tables, warnings };
}

/** Corrige la dirección del sitio; si falla, avisa (el sitio sigue restaurado). */
async function fixUrlsSafe(ctx: OpContext, site: AnySite): Promise<void> {
	try {
		const r = await fixSiteUrls(site);
		if (r.from) logger().info(`${site.name}: dirección ${r.from} → ${r.to}`);
	} catch (e) {
		ctx.warn(
			`No se pudo ajustar la dirección de ${site.name}`,
			`${errorMessage(e)}\nUsa "Reparar dirección del sitio" en el menú ⋯ del panel.`,
		);
	}
}

/** Repara la dirección de un sitio ya existente (arranca el sitio si hace falta). */
export async function repairSiteUrls(
	site: AnySite,
): Promise<{ from: string; to: string; wpConfig: boolean }> {
	const wpConfig = await fixWpConfig(sitePath(site));
	const wasRunning = isRunning(site);
	if (!wasRunning) await startSite(site);
	try {
		return { ...(await fixSiteUrls(site)), wpConfig };
	} finally {
		if (!wasRunning) await stopSite(getSite(site.id), false).catch(() => undefined);
	}
}

/* ------------------------------------------------------------ bajar a este PC */

async function uniqueDir(base: string): Promise<string> {
	let d = base;
	for (let i = 2; await exists(d); i++) d = `${base}-${i}`;
	return d;
}

/** Crea un sitio en Local a partir de un ZIP (respaldo o export de Local). */
export async function downloadFromZip(
	ctx: OpContext,
	zip: string,
	sitesRoot: string,
): Promise<{ site: AnySite; dir: string; info: BackupInfo | null }> {
	const { siteJson: sj, info } = await inspectZip(zip);
	if (!sj) throw new Error('El ZIP no trae local-site.json.');
	const name: string = sj.name ?? path.basename(zip, '.zip');
	const label = `Bajando ${name}`;
	const sites = Object.values(getSites()) as AnySite[];
	let id: string = sj.id;
	if (id && getSite(id)) {
		throw new Error(
			`"${name}" ya está en este PC. Usa "Actualizar el sitio con el respaldo" en su lugar.`,
		);
	}
	const clash = sites.find((s) => s.domain === sj.domain);
	if (clash) {
		throw new Error(
			`El dominio ${sj.domain} ya lo usa "${clash.name}" en este PC. Cambia el dominio de uno de los dos antes de bajarlo.`,
		);
	}
	if (!id) id = Math.random().toString(36).slice(2, 11);
	const folder =
		info?.folder ??
		(sj.path ? path.basename(String(sj.path).replace(/\\/g, '/')) : null) ??
		name.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
	await fsp.mkdir(sitesRoot, { recursive: true });
	const dir = await uniqueDir(path.join(sitesRoot, folder));

	await extractZip(zip, dir, {
		skip: ZIP_META,
		onProgress: (n, t) => ctx.progress(label, `Extrayendo ${n}/${t} archivos…`, pct(n, t)),
	});
	await fixWpConfig(dir);

	ctx.progress(label, 'Registrando en Local…');
	const json = {
		...portableSiteJson(sj),
		id,
		path: dir,
		ports: {},
		hostConnections: null,
		workspace: null,
		mysql: { database: 'local', user: 'root', password: 'root' },
		localVersion: (process as unknown as { localVersion?: string }).localVersion,
	};
	const { siteData, sitesOrganization } = cradle();
	siteData.addSite(id, json);
	sitesOrganization.moveSitesToGroup([id], defaultGroupId(), true);
	let site = getSite(id);
	try {
		ctx.progress(label, 'Preparando PHP, MySQL y Nginx (puede descargar versiones)…');
		await provisionSafely(site);
		site = getSite(id);
		ctx.progress(label, 'Importando la base de datos…');
		const sqlDir = path.join(dir, 'app', 'sql');
		const sqls = (await fsp.readdir(sqlDir).catch(() => [] as string[]))
			.filter((f) => f.toLowerCase().endsWith('.sql'))
			.map((f) => path.join(sqlDir, f));
		const local = sqls.find((f) => path.basename(f).toLowerCase() === 'local.sql');
		await importSqlFiles(site, local ? [local] : sqls);
		await checkDatabase(site);
		ctx.progress(label, 'Ajustando la dirección del sitio a este PC…');
		await fixUrlsSafe(ctx, site);
		await stopSite(site, false);
	} catch (e) {
		logger().error(`No se pudo bajar ${id}: ${errorMessage(e)}`);
		const s = getSite(id);
		if (s) {
			await stopSite(s, false).catch(() => undefined);
			await removeFromLocal(s).catch(() => undefined); // nunca borra archivos
		}
		const failed = `${dir}${FAILED}${stamp()}`;
		await fsp.rename(dir, failed).catch(() => undefined);
		if (await exists(failed)) ctx.state.addLeftover(failed);
		await ctx.state.save();
		throw new Error(`No se pudo bajar "${name}": ${errorMessage(e)}`);
	}
	return { site: getSite(id), dir, info };
}

export async function downloadSite(
	ctx: OpContext,
	bdir: string,
	version: VersionName,
	sitesRoot: string,
): Promise<{ name: string; dir: string }> {
	const zip = path.join(bdir, `${version}.zip`);
	const { site, dir, info } = await downloadFromZip(ctx, zip, sitesRoot);
	if (info) {
		const files = await listSiteFiles(dir, excluder(ctx));
		ctx.state.setSynced(site.id, {
			versionId: info.versionId,
			filesFp: filesFingerprint(files),
			dbHash: await sqlHash(path.join(dir, 'app', 'sql', 'local.sql')),
		});
		await ctx.state.save();
	}
	return { name: site.name, dir };
}

/* ------------------------------------------------------------ transición desde la v1 */

/** ¿El sitio sigue viviendo en el disco (v1)? */
export async function livesOnDisk(site: AnySite, legacyRoots: string[]): Promise<boolean> {
	if (await isLink(mysqlDataDir(site))) return true;
	const p = sitePath(site);
	return legacyRoots.some((r) => {
		const a = path.resolve(p).toLowerCase();
		const b = path.resolve(r).toLowerCase();
		return a.startsWith(b + path.sep);
	});
}

const v1Exclude: ExcludeFn = (rel) => {
	const r = rel.replace(/\\/g, '/').toLowerCase();
	return r === 'app/database' || r.startsWith('app/database/') || r === '.local-portable-site.json';
};

/**
 * Regresa a este PC un sitio que la v1 dejó viviendo en el disco:
 * archivos a <carpeta de sitios>\<sitio> (reutilizando el original *.migrado-* si existe) y la BD
 * de vuelta a %APPDATA%\Local\run\<id>\mysql\data. La carpeta del disco se renombra, no se borra.
 */
export async function bringBackSite(
	ctx: OpContext,
	siteId: string,
	sitesRoot: string,
): Promise<{ name: string; dest: string; tables: number }> {
	let site = getSite(siteId);
	if (!site) throw new Error(`Sitio ${siteId} no encontrado.`);
	const name = site.name;
	const label = `Regresando ${name}`;
	const src = sitePath(site);
	const dest = path.join(sitesRoot, path.basename(src));
	if (samePath(src, dest)) throw new Error(`"${name}" ya está en ${dest}.`);
	if (!(await exists(src))) throw new Error(`"${name}": no existe ${src} (¿disco conectado?).`);

	const dataDir = mysqlDataDir(site);
	const linked = await isLink(dataDir);
	const diskDb = linked ? await linkTarget(dataDir) : null;
	if (linked && (!diskDb || !(await isDir(diskDb)))) {
		throw new Error(`"${name}": la base de datos del disco no está disponible (${diskDb}).`);
	}

	const orig = [...ctx.state.legacy.migratedOriginals]
		.reverse()
		.find((o) => o.siteId === siteId && samePath(o.originalPath, dest));
	const origAvailable = !!orig && (await exists(orig.renamedTo)) && !(await exists(dest));
	if ((await exists(dest)) && !origAvailable) {
		throw new Error(`"${name}": ya existe ${dest}. Muévela o bórrala antes de regresar el sitio.`);
	}

	const wasRunning = isRunning(site);
	ctx.progress(label, 'Deteniendo el sitio y guardando su base de datos…');
	if (wasRunning) await stopSite(site, true);

	const { siteData } = cradle();
	let renamedOrig = false;
	let junctionRemoved = false;
	let tables = 0;
	try {
		const onCopy =
			(what: string) =>
			(p: { files: number; totalFiles: number; bytes: number; totalBytes: number }) =>
				ctx.progress(
					label,
					`${what} ${p.files}/${p.totalFiles} archivos (${formatBytes(p.bytes)} de ${formatBytes(p.totalBytes)})`,
					pct(p.bytes, p.totalBytes),
				);
		if (origAvailable && orig) {
			await fsp.rename(orig.renamedTo, dest);
			renamedOrig = true;
			const r = await mirrorDir(src, dest, onCopy('Sincronizando'), v1Exclude);
			logger().info(`${name}: ${r.copied} archivos copiados, ${r.removed} borrados al regresar.`);
		} else {
			await copyDir(src, dest, onCopy('Copiando'), v1Exclude);
		}

		if (linked && diskDb) {
			await removeJunction(dataDir);
			junctionRemoved = true;
			await copyDir(diskDb, dataDir, onCopy('Copiando base de datos'));
		}

		siteData.updateSite(siteId, { id: siteId, path: dest });
		site = getSite(siteId);
		ctx.progress(label, 'Comprobando que el sitio arranca desde este PC…');
		await startSite(site);
		tables = await checkDatabase(site);
		await stopSite(site, true); // deja un local.sql fresco en la nueva carpeta
	} catch (e) {
		logger().error(`Revirtiendo regreso de ${siteId}: ${errorMessage(e)}`);
		await stopSite(getSite(siteId), false).catch(() => undefined);
		if (junctionRemoved && diskDb && !(await isLink(dataDir))) {
			if (await exists(dataDir)) {
				const bad = `${dataDir}${FAILED}${stamp()}`;
				await fsp.rename(dataDir, bad).catch(() => undefined);
				if (await exists(bad)) ctx.state.addLeftover(bad);
			}
			await createJunction(diskDb, dataDir).catch(() => undefined);
		}
		siteData.updateSite(siteId, { id: siteId, path: src });
		if (renamedOrig && orig) {
			await fsp.rename(dest, orig.renamedTo).catch(() => undefined);
		} else if (await exists(dest)) {
			const bad = `${dest}${FAILED}${stamp()}`;
			await fsp.rename(dest, bad).catch(() => undefined);
			if (await exists(bad)) ctx.state.addLeftover(bad);
		}
		if (wasRunning) await startSite(getSite(siteId)).catch(() => undefined);
		await ctx.state.save();
		throw new Error(`"${name}" no se regresó (quedó como estaba): ${errorMessage(e)}`);
	}

	// La carpeta del disco NO se borra: se renombra para que quede claro que ya no se usa.
	const returned = `${src}${RETURNED}${stamp()}`;
	try {
		await fsp.rename(src, returned);
		ctx.state.addLeftover(returned);
	} catch (e) {
		ctx.warn(`No se pudo renombrar ${src}`, errorMessage(e));
	}
	if (renamedOrig && orig) {
		ctx.state.legacy.migratedOriginals = ctx.state.legacy.migratedOriginals.filter(
			(o) => o !== orig,
		);
	}
	await ctx.state.save();
	if (wasRunning) await startSite(getSite(siteId)).catch(() => undefined);
	return { name, dest, tables };
}
