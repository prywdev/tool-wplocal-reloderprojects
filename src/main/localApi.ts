/**
 * Envoltura de los servicios internos de Local que usa el addon.
 * Verificado contra Local 10.2.x (app.asar: SiteProcessManagerService, SiteProvisionerService,
 * DeleteSiteService, SiteDatabaseService, Importer).
 */
import path from 'node:path';
import * as LocalMain from '@getflywheel/local/main';
import { exists, fsp } from './fsutil';
import { isLink, removeJunction } from './junction';

// biome-ignore lint/suspicious/noExplicitAny: los servicios internos no están completamente tipados.
export type AnySite = any;

// biome-ignore lint/suspicious/noExplicitAny: idem
export function cradle(): any {
	return LocalMain.getServiceContainer().cradle;
}

export function logger() {
	return cradle().localLogger.child({ thread: 'main', addon: 'local-portable-sites' });
}

export function getSite(id: string): AnySite | null {
	return cradle().siteData.getSite(id);
}

export function getSites(): Record<string, AnySite> {
	return cradle().siteData.getSites();
}

// biome-ignore lint/suspicious/noExplicitAny: SiteJSON de Local
export function siteJson(site: AnySite): Record<string, any> {
	return typeof site.toJSON === 'function' ? site.toJSON() : { ...site };
}

export function sitePath(site: AnySite): string {
	return site.longPath ?? site.path;
}

export function mysqlDataDir(site: AnySite): string {
	return path.join(site.paths.runData, 'mysql', 'data');
}

export function siteStatus(site: AnySite): string {
	try {
		return cradle().siteProcessManager.getSiteStatus(site) ?? 'halted';
	} catch {
		return 'halted';
	}
}

export function isRunning(site: AnySite): boolean {
	return siteStatus(site) === 'running';
}

export async function stopSite(site: AnySite, dumpDatabase: boolean): Promise<void> {
	await cradle().siteProcessManager.stop(site, { dumpDatabase, updateStatus: true });
}

export async function startSite(site: AnySite): Promise<void> {
	await cradle().siteProcessManager.start(site);
}

/** Comprueba que MySQL responde y que la BD `local` tiene tablas. Devuelve nº de tablas. */
export async function checkDatabase(site: AnySite): Promise<number> {
	const { siteDatabase } = cradle();
	const ok = await siteDatabase.waitForDB(site);
	if (ok === false) throw new Error('MySQL no respondió.');
	const out: string = await siteDatabase.runQuery(
		site,
		"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='local';",
	);
	return Number.parseInt(String(out).trim(), 10) || 0;
}

/**
 * Prepara un sitio nuevo (puertos, carpetas de configuración, MySQL vacío) sin el comportamiento
 * por defecto de Local en caso de error, que envía la carpeta del sitio a la papelera.
 */
export async function provisionSafely(site: AnySite): Promise<void> {
	const sp = cradle().siteProvisioner;
	const original = sp.onProvisionError;
	sp.onProvisionError = async (s: AnySite, e: Error) => {
		logger().error(`Fallo al preparar el sitio ${s?.id}: ${e?.message}`);
	};
	try {
		await sp.provision(site);
	} finally {
		sp.onProvisionError = original;
	}
}

/**
 * Quita un sitio de la lista de Local SIN borrar sus archivos.
 * Antes elimina el junction de la BD (si existe) para que Local no pueda borrar la base del disco
 * al limpiar %APPDATA%\Local\run\<id>.
 */
export async function removeFromLocal(site: AnySite): Promise<void> {
	const dataDir = mysqlDataDir(site);
	if (await isLink(dataDir)) {
		await removeJunction(dataDir);
	}
	// segunda comprobación defensiva: nada dentro de run\<id>\mysql debe ser un enlace
	const mysqlRun = path.join(site.paths.runData, 'mysql');
	if (await exists(mysqlRun)) {
		for (const name of await fsp.readdir(mysqlRun)) {
			if (await isLink(path.join(mysqlRun, name))) {
				await removeJunction(path.join(mysqlRun, name));
			}
		}
	}
	await cradle().deleteSite.deleteSite({ site, trashFiles: false, updateHosts: true });
}

export function defaultGroupId(): string {
	try {
		const groups = cradle().sitesOrganization.getSiteGroups();
		if (Array.isArray(groups) && groups.length) {
			return (groups.find((g: { id: string }) => g.id === 'default') ?? groups[0]).id;
		}
	} catch {
		/* usar 'default' */
	}
	return 'default';
}

/** Importa archivos .sql en la BD `local` (misma lógica que Importer.importSQLMysqlSource de Local). */
export async function importSqlFiles(site: AnySite, files: string[]): Promise<void> {
	const { runSiteSQLCmd, importSQLFile } = cradle();
	const db = site.mysql?.database || 'local';
	const run = (query: string) => runSiteSQLCmd({ site, query });
	const sorted = [...files].sort((a, b) => {
		const rank = (f: string) =>
			/-schema-create\.sql$/.test(f) ? 0 : /-schema\.sql$/.test(f) ? 1 : 2;
		return rank(a) - rank(b);
	});
	const existingMode = String(await run('SELECT @@SQL_MODE;')).trim();
	await run("SET GLOBAL SQL_MODE='NO_AUTO_VALUE_ON_ZERO';");
	try {
		await run(
			`SET names 'utf8'; DROP DATABASE IF EXISTS ${db}; CREATE DATABASE IF NOT EXISTS ${db};`,
		);
		const failed: string[] = [];
		let ok = 0;
		for (const f of sorted) {
			if (/^sys[.-]/.test(path.basename(f))) continue;
			try {
				await importSQLFile(site, f);
				ok++;
			} catch (e) {
				failed.push(`${path.basename(f)}: ${(e as Error).message}`);
			}
		}
		if (!ok) throw new Error(`No se pudo importar ningún archivo SQL.\n${failed.join('\n')}`);
		if (failed.length) logger().warn(`SQL con errores: ${failed.join(' | ')}`);
	} finally {
		await run(`SET GLOBAL SQL_MODE='${existingMode}';`).catch(() => undefined);
	}
}

/** Vuelca la BD del sitio (debe estar iniciado) en `dest`. */
export async function dumpDatabase(site: AnySite, dest: string): Promise<string> {
	return cradle().siteDatabase.dump(site, dest);
}

/**
 * Pone la dirección de WordPress (home/siteurl y todas sus apariciones en la BD) igual a la que Local
 * le dio al sitio en este PC. Hace falta porque en modo "localhost" la dirección lleva el puerto
 * (http://localhost:10022) y cada PC asigna puertos distintos. Es lo mismo que hace el importador de
 * Local (ChangeSiteDomainService.changeSiteDomainToHost). El sitio debe estar iniciado.
 * Devuelve la dirección anterior y la nueva.
 */
export async function fixSiteUrls(site: AnySite): Promise<{ from: string; to: string }> {
	const fresh = getSite(site.id) ?? site; // objeto nuevo: el servicio de Local lo modifica
	const { siteDatabase, changeSiteDomain } = cradle();
	let from = '';
	try {
		const prefix = await siteDatabase.getTablePrefix(fresh);
		from = String(
			await siteDatabase.runQuery(
				fresh,
				`SELECT option_value FROM ${prefix}options WHERE option_name='home' LIMIT 1`,
			),
		).trim();
	} catch {
		/* solo informativo */
	}
	await changeSiteDomain.changeSiteDomainToHost(fresh);
	return { from, to: String(fresh.url ?? fresh.host ?? '') };
}

export async function restartRouter(): Promise<void> {
	try {
		await cradle().router.restart();
	} catch (e) {
		logger().warn(`No se pudo reiniciar el router: ${(e as Error).message}`);
	}
}
