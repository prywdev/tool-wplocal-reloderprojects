/**
 * Orquestador v2: detector del disco de respaldos, comparación al conectarlo, cola de operaciones
 * (una a la vez) y resumen para el panel.
 */
import path from 'node:path';
import * as LocalMain from '@getflywheel/local/main';
import {
	ADDON_ROUTE,
	type BackupRootView,
	type CleanupItem,
	type DecisionItem,
	IPC,
	type NoticeEvent,
	type Overview,
	type Settings,
	type SiteRow,
} from '../shared/types';
import {
	type BackupRoot,
	type BackupSiteDir,
	type VersionName,
	createBackupRoot,
	listBackupSites,
	readBackupInfo,
	readBackupRoot,
} from './archive';
import type { CompareResult } from './compare';
import { dirStats, formatBytes } from './copy';
import { driveOf, errorMessage, exists, fsp, hostname, isInside, samePath } from './fsutil';
import { isLink, linkTarget } from './junction';
import {
	type AnySite,
	getSite,
	getSites,
	isRunning,
	logger,
	mysqlDataDir,
	sitePath,
} from './localApi';
import {
	type OpContext,
	PRE_RESTORE,
	RETURNED,
	backupSite,
	bringBackSite,
	compareSite,
	downloadFromZip,
	downloadSite,
	livesOnDisk,
	repairSiteUrls,
	restoreSite,
} from './operations';
import { type LegacyLibrary, findMarked, mountedDriveRoots, readLegacyLibrary } from './scanner';
import { PortableState } from './state';

// biome-ignore lint/suspicious/noExplicitAny: contexto de Electron entregado por Local
type Electron = any;

/** cada cuánto se revisan en silencio los sitios detenidos */
const QUIET_EVERY_MS = 5 * 60 * 1000;

interface Cached extends CompareResult {
	checkedAt: string;
}

export class Controller {
	private state: PortableState;
	private busy: string | null = null;
	private root: BackupRoot | null = null;
	private legacyLibs: LegacyLibrary[] = [];
	private driveSig = '';
	private scannedOnce = false;
	private cache = new Map<string, Cached>();
	private reviewPending = false;
	private timer: NodeJS.Timeout | null = null;
	/** cuenta operaciones; si cambia durante una revisión silenciosa, se descarta su resultado */
	private opSeq = 0;
	private quietRunning = false;
	private lastCompare = 0;

	constructor(
		private electron: Electron,
		userDataPath: string,
	) {
		this.state = new PortableState(userDataPath);
	}

	async init(): Promise<void> {
		await this.state.load();
		this.registerIpc();
		setTimeout(() => {
			void this.tick(true);
			this.timer = setInterval(() => void this.tick(false), 10000);
		}, 6000);
	}

	dispose(): void {
		if (this.timer) clearInterval(this.timer);
	}

	/* -------------------------------------------------------------- utilidades */

	private emitChanged(): void {
		LocalMain.sendIPCEvent(IPC.changed);
	}

	private notice(n: NoticeEvent): void {
		LocalMain.sendIPCEvent(IPC.notice, n);
		logger().info(`[${n.type}] ${n.title}: ${n.message}`);
	}

	/** Aviso de Windows (fuera de Local). */
	private osNotify(title: string, body: string): void {
		try {
			const { Notification } = this.electron;
			if (Notification?.isSupported?.()) new Notification({ title, body }).show();
		} catch {
			/* sin notificaciones */
		}
	}

	private win(): unknown {
		return (global as { mainWindow?: unknown }).mainWindow;
	}

	private ctx(): OpContext {
		return {
			state: this.state,
			progress: (label, detail, percent) =>
				LocalMain.sendIPCEvent(IPC.progress, { label, detail, percent: percent ?? null }),
			warn: (title, message) => this.notice({ type: 'warning', title, message }),
			trash: async (p) => {
				try {
					await this.electron.shell.trashItem(p);
				} catch {
					await fsp.rm(p, { recursive: true, force: true });
				}
			},
		};
	}

	/** Ejecuta una operación en exclusiva. */
	private async run<T>(label: string, fn: () => Promise<T>): Promise<T> {
		if (this.busy) throw new Error(`Espera a que termine: ${this.busy}`);
		this.busy = label;
		this.opSeq++;
		this.emitChanged();
		LocalMain.sendIPCEvent(IPC.progress, { label, detail: 'Iniciando…', percent: null });
		try {
			return await fn();
		} finally {
			this.busy = null;
			LocalMain.sendIPCEvent(IPC.progress, { label, done: true });
			this.emitChanged();
		}
	}

	private requireRoot(): BackupRoot {
		if (!this.root)
			throw new Error('Conecta el disco de respaldos (o crea la carpeta de respaldos).');
		return this.root;
	}

	private legacyRoots(): string[] {
		const roots = this.legacyLibs.map((l) => l.root);
		for (const l of Object.values(this.state.legacy.libraries)) {
			if (!roots.some((r) => samePath(r, l.root))) roots.push(l.root);
		}
		return roots;
	}

	private async backupsBySite(): Promise<Map<string, BackupSiteDir>> {
		const map = new Map<string, BackupSiteDir>();
		if (!this.root) return map;
		for (const b of await listBackupSites(this.root.root)) {
			const id = (b.actual ?? b.anterior)?.siteId;
			if (id) map.set(id, b);
		}
		return map;
	}

	/** Valida que `dir` sea la carpeta de un sitio dentro del disco de respaldos. */
	private checkBackupDir(dir: string): void {
		const root = this.requireRoot();
		if (!isInside(dir, root.root) || samePath(dir, root.root)) {
			throw new Error('Esa carpeta no está en el disco de respaldos.');
		}
	}

	/* ------------------------------------------------------------ detector */

	async tick(force: boolean): Promise<void> {
		if (this.busy) return;
		try {
			const drives = await mountedDriveRoots();
			const sig = drives.join('|');
			let root: BackupRoot | null = this.root;
			if (force || !this.scannedOnce || sig !== this.driveSig) {
				const roots = await findMarked(readBackupRoot, drives);
				const known = roots.find((r) => this.state.backupRoots[r.libraryId]);
				root = known ?? roots[0] ?? null;
				this.legacyLibs = await findMarked(readLegacyLibrary, drives);
			} else if (root && !(await readBackupRoot(root.root))) {
				root = null;
			}
			this.driveSig = sig;
			this.scannedOnce = true;

			const appeared = !!root && root.libraryId !== this.root?.libraryId;
			const gone = !root && !!this.root;
			this.root = root;
			if (gone) {
				this.cache.clear();
				this.reviewPending = false;
				this.emitChanged();
			}
			if (appeared && root) {
				this.state.rememberBackupRoot(root.libraryId, root.root, root.name);
				await this.state.save();
				this.cache.clear();
				this.emitChanged();
				this.notice({
					type: 'info',
					title: `Disco de respaldos conectado (${driveOf(root.root)})`,
					message: root.root,
				});
				if (this.state.settings.autoCompare) await this.compareAndReview(true);
			} else if (root && Date.now() - this.lastCompare > QUIET_EVERY_MS) {
				void this.quietCompare();
			}
		} catch (e) {
			logger().warn(`Fallo del detector: ${errorMessage(e)}`);
		}
	}

	/** Compara todos los sitios; si hay diferencias abre el panel con el diálogo de decisiones. */
	private async compareAndReview(fromConnect: boolean): Promise<void> {
		await this.run('Comparando sitios con el disco', () => this.compareAll());
		const rows = (await this.overview()).rows;
		const diffs = rows.filter((r) => !['same', 'unknown', 'damaged'].includes(r.status));
		if (diffs.length) {
			this.reviewPending = true;
			this.emitChanged();
			if (fromConnect) {
				this.osNotify(
					'Respaldos de Local',
					`${diffs.length} sitio(s) con diferencias entre este PC y el disco.`,
				);
				LocalMain.sendIPCEvent('goToRoute', ADDON_ROUTE);
			}
		} else if (fromConnect) {
			this.osNotify('Respaldos de Local', 'Todos los sitios están al día con el disco.');
		}
	}

	/**
	 * Revisión silenciosa (cada pocos minutos, sin bloquear el panel) de los sitios detenidos:
	 * su BD está en app\\sql\\local.sql, así que no hace falta volcarla. Mantiene al día los avisos.
	 */
	private async quietCompare(): Promise<void> {
		if (this.quietRunning || this.busy || !this.root) return;
		this.quietRunning = true;
		this.lastCompare = Date.now();
		const seq = this.opSeq;
		try {
			const ctx = { ...this.ctx(), progress: () => undefined };
			const backups = await this.backupsBySite();
			const legacy = this.legacyRoots();
			const results = new Map<string, Cached>();
			for (const s of Object.values(getSites()) as AnySite[]) {
				if (isRunning(s) || (await livesOnDisk(s, legacy))) continue;
				if (this.busy || this.opSeq !== seq) return;
				try {
					const r = await compareSite(ctx, s, backups.get(s.id) ?? null);
					results.set(s.id, { ...r, checkedAt: new Date().toISOString() });
				} catch {
					/* se reintentará */
				}
			}
			if (this.opSeq !== seq) return;
			let changed = false;
			for (const [id, r] of results) {
				const prev = this.cache.get(id);
				if (prev?.status !== r.status) changed = true;
				this.cache.set(id, r);
			}
			await this.state.save();
			if (changed) this.emitChanged();
		} finally {
			this.quietRunning = false;
		}
	}

	private async compareAll(): Promise<void> {
		this.lastCompare = Date.now();
		const ctx = this.ctx();
		const backups = await this.backupsBySite();
		const sites = Object.values(getSites()) as AnySite[];
		const legacy = this.legacyRoots();
		let i = 0;
		for (const s of sites) {
			i++;
			ctx.progress(
				'Comparando sitios con el disco',
				`${s.name} (${i}/${sites.length})`,
				Math.round((i / sites.length) * 100),
			);
			try {
				const r = await compareSite(ctx, s, backups.get(s.id) ?? null);
				if (await livesOnDisk(s, legacy)) {
					// mientras viva en el disco no se restaura sobre él
					if (r.suggested === 'restore') r.suggested = 'skip';
					r.note = `${r.note ? `${r.note} ` : ''}Vive en el disco: usa "Regresar a este PC".`;
				}
				this.cache.set(s.id, { ...r, checkedAt: new Date().toISOString() });
			} catch (e) {
				this.cache.set(s.id, {
					status: 'unknown',
					suggested: 'skip',
					note: `No se pudo comparar: ${errorMessage(e)}`,
					checkedAt: new Date().toISOString(),
				});
			}
		}
		await this.state.save();
	}

	/* ------------------------------------------------------------ resumen */

	async overview(): Promise<Overview> {
		const backups = await this.backupsBySite();
		const legacy = this.legacyRoots();
		const rows: SiteRow[] = [];
		for (const s of Object.values(getSites()) as AnySite[]) {
			const p = sitePath(s);
			const b = backups.get(s.id) ?? null;
			const c = this.cache.get(s.id);
			const pathOk = await exists(path.join(p, 'app', 'public'));
			let status: SiteRow['status'] = c?.status ?? 'unknown';
			let suggested: SiteRow['suggested'] = c?.suggested ?? 'skip';
			let note = c?.note;
			if (!pathOk) {
				status = 'damaged';
				suggested = 'skip';
				note = `No existe ${p}\\app\\public${legacy.some((r) => isInside(p, r)) ? ' (¿disco desconectado?)' : ''}.`;
			} else if (!c && this.root && !b) {
				status = 'no-backup';
				suggested = 'backup';
			}
			rows.push({
				key: s.id,
				siteId: s.id,
				name: s.name,
				domain: s.domain,
				localPath: p,
				running: isRunning(s),
				livesOnDisk: await livesOnDisk(s, legacy),
				backupDir: b?.dir ?? null,
				actual: b?.actual ?? null,
				anterior: b?.anterior ?? null,
				status,
				suggested,
				checkedAt: c?.checkedAt ?? null,
				note,
				preRestore: this.latestPreRestore(p),
			});
		}
		for (const [id, b] of backups) {
			if (getSite(id)) continue;
			const info = b.actual ?? b.anterior;
			rows.push({
				key: b.dir,
				siteId: id,
				name: info?.name ?? path.basename(b.dir),
				domain: info?.domain ?? null,
				localPath: null,
				running: false,
				livesOnDisk: false,
				backupDir: b.dir,
				actual: b.actual,
				anterior: b.anterior,
				status: 'only-disk',
				suggested: 'download',
				checkedAt: null,
			});
		}
		rows.sort((a, b) => a.name.localeCompare(b.name));

		let backupRoot: BackupRootView | null = null;
		if (this.root) {
			let free: number | null = null;
			try {
				// biome-ignore lint/suspicious/noExplicitAny: statfs existe desde Node 18.15
				const st = await (fsp as any).statfs(this.root.root);
				free = Number(st.bavail) * Number(st.bsize);
			} catch {
				/* sin statfs */
			}
			let used = 0;
			for (const b of backups.values())
				used += (b.actual?.zipBytes ?? 0) + (b.anterior?.zipBytes ?? 0);
			backupRoot = {
				libraryId: this.root.libraryId,
				name: this.root.name,
				root: this.root.root,
				drive: driveOf(this.root.root),
				freeBytes: free,
				usedBytes: used,
			};
		}

		return {
			busy: this.busy,
			settings: this.state.settings,
			hostname: hostname(),
			backupRoot,
			legacyRoots: this.legacyLibs.map((l) => l.root),
			rows,
			reviewPending: this.reviewPending,
			cleanup: await this.cleanupItems(),
		};
	}

	private latestPreRestore(dir: string): string | null {
		const prefix = `${path.basename(dir)}${PRE_RESTORE}`.toLowerCase();
		const list = this.state.leftovers
			.filter(
				(p) =>
					samePath(path.dirname(p), path.dirname(dir)) &&
					path.basename(p).toLowerCase().startsWith(prefix),
			)
			.sort();
		return list.length ? list[list.length - 1] : null;
	}

	/** Tamaño de las carpetas de limpieza (se calcula en segundo plano y se guarda). */
	private sizes = new Map<string, number>();
	private sizing = false;

	private computeSizes(paths: string[]): void {
		if (this.sizing) return;
		this.sizing = true;
		void (async () => {
			for (const p of paths) {
				if (this.sizes.has(p)) continue;
				try {
					this.sizes.set(p, (await dirStats(p)).bytes);
				} catch {
					this.sizes.set(p, 0);
				}
			}
			this.sizing = false;
			this.emitChanged();
		})();
	}

	private async cleanupItems(): Promise<CleanupItem[]> {
		const items: CleanupItem[] = [];
		const nameOf = (base: string, marker: string) => base.slice(0, base.indexOf(marker));
		for (const p of this.state.leftovers) {
			if (!(await exists(p))) continue;
			const base = path.basename(p);
			const kind: CleanupItem['kind'] = base.includes(RETURNED)
				? 'returned'
				: base.includes(PRE_RESTORE)
					? 'pre-restore'
					: 'failed';
			const label =
				kind === 'returned'
					? `${nameOf(base, RETURNED)}: copia vieja que quedó en el disco externo`
					: kind === 'pre-restore'
						? `${nameOf(base, PRE_RESTORE)}: cómo estaba antes de restaurarlo`
						: `${base}: restos de una operación que falló`;
			items.push({ path: p, kind, label, bytes: this.sizes.get(p) ?? null });
		}
		// BDs viejas que la v1 apartó en C: (solo cuando el sitio ya no vive en el disco)
		const legacy = this.legacyRoots();
		for (const [id, p] of Object.entries(this.state.legacy.dbBackups)) {
			if (!(await exists(p))) continue;
			const s = getSite(id);
			if (s && (await livesOnDisk(s, legacy))) continue;
			items.push({
				path: p,
				kind: 'db-backup',
				label: `${s?.name ?? id}: base de datos vieja guardada en este PC`,
				bytes: this.sizes.get(p) ?? null,
			});
		}
		const missing = items.filter((i) => i.bytes == null).map((i) => i.path);
		if (missing.length) this.computeSizes(missing);
		return items;
	}

	/* ------------------------------------------------------------ acciones */

	async createRoot(root: string, name: string): Promise<void> {
		const r = await createBackupRoot(root, name || path.basename(root));
		this.state.rememberBackupRoot(r.libraryId, r.root, r.name);
		await this.state.save();
		this.root = null; // fuerza "apareció" para comparar
		await this.tick(true);
	}

	async compare(): Promise<void> {
		this.requireRoot();
		await this.compareAndReview(false);
	}

	dismissReview(): void {
		this.reviewPending = false;
		this.emitChanged();
	}

	private async doBackup(site: AnySite): Promise<string> {
		const root = this.requireRoot();
		const { info } = await backupSite(this.ctx(), site, root.root);
		this.cache.set(site.id, {
			status: 'same',
			suggested: 'skip',
			checkedAt: new Date().toISOString(),
		});
		return `${site.name} (${formatBytes(info.zipBytes)})`;
	}

	private async doRestore(site: AnySite, version: VersionName): Promise<string> {
		const b = (await this.backupsBySite()).get(site.id);
		if (!b) throw new Error(`"${site.name}" no tiene respaldo en el disco.`);
		const r = await restoreSite(this.ctx(), site, b.dir, version);
		this.cache.set(site.id, {
			status: version === 'actual' ? 'same' : 'backup-newer',
			suggested: 'skip',
			note: version === 'anterior' ? 'Restaurado a la versión anterior.' : undefined,
			checkedAt: new Date().toISOString(),
		});
		for (const w of r.warnings) this.notice({ type: 'warning', title: site.name, message: w });
		return `${site.name} (${r.tables} tablas)`;
	}

	private async doDownload(bdir: string, version: VersionName): Promise<string> {
		this.checkBackupDir(bdir);
		const r = await downloadSite(this.ctx(), bdir, version, this.state.settings.sitesRoot);
		return `${r.name} → ${r.dir}`;
	}

	private report(title: string, ok: string[], errors: string[]): void {
		if (ok.length) this.notice({ type: 'success', title, message: ok.join('\n') });
		if (errors.length)
			this.notice({ type: 'error', title: `${title}: con errores`, message: errors.join('\n') });
	}

	async backup(siteIds: string[]): Promise<void> {
		this.requireRoot();
		await this.run(siteIds.length > 1 ? 'Respaldando sitios' : 'Respaldando', async () => {
			const ok: string[] = [];
			const errors: string[] = [];
			for (const id of siteIds) {
				const s = getSite(id);
				if (!s) continue;
				try {
					ok.push(await this.doBackup(s));
				} catch (e) {
					errors.push(errorMessage(e));
				}
			}
			this.report('Respaldo guardado en el disco', ok, errors);
		});
	}

	async restore(siteId: string, version: VersionName): Promise<void> {
		const site = getSite(siteId);
		if (!site) throw new Error('Sitio no encontrado.');
		await this.run(`Restaurando ${site.name}`, async () => {
			const msg = await this.doRestore(site, version);
			this.notice({
				type: 'success',
				title:
					version === 'actual'
						? 'Sitio actualizado con el respaldo'
						: 'Sitio vuelto a la versión anterior',
				message: `${msg}. Cómo estaba antes quedó en "${path.basename(sitePath(site))}${PRE_RESTORE}…" (se puede borrar en Limpieza).`,
			});
		});
	}

	async download(bdir: string, version: VersionName): Promise<void> {
		await this.run('Bajando sitio a este PC', async () => {
			const msg = await this.doDownload(bdir, version);
			this.notice({ type: 'success', title: 'Sitio bajado a este PC', message: msg });
		});
	}

	async apply(items: DecisionItem[]): Promise<void> {
		const todo = items.filter((i) => i.decision !== 'skip');
		this.reviewPending = false;
		if (!todo.length) {
			this.emitChanged();
			return;
		}
		await this.run('Aplicando decisiones', async () => {
			const ok: string[] = [];
			const errors: string[] = [];
			for (const it of todo) {
				try {
					if (it.decision === 'download') {
						ok.push(`Bajado: ${await this.doDownload(it.key, 'actual')}`);
						continue;
					}
					const s = getSite(it.key);
					if (!s) throw new Error(`Sitio ${it.key} no encontrado.`);
					if (it.decision === 'backup') ok.push(`Respaldado: ${await this.doBackup(s)}`);
					if (it.decision === 'restore')
						ok.push(`Actualizado: ${await this.doRestore(s, 'actual')}`);
				} catch (e) {
					errors.push(errorMessage(e));
				}
			}
			this.report('Decisiones aplicadas', ok, errors);
		});
	}

	async exportCopy(bdir: string, version: VersionName): Promise<string | null> {
		this.checkBackupDir(bdir);
		const info = await readBackupInfo(bdir, version);
		if (!info) throw new Error('No existe esa versión.');
		const d = new Date(info.createdAt);
		const z = (n: number) => String(n).padStart(2, '0');
		const fname = `${info.folder}-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}.zip`;
		const r = await this.electron.dialog.showSaveDialog(this.win(), {
			title: `Copiar respaldo de ${info.name}`,
			defaultPath: fname,
			filters: [{ name: 'ZIP', extensions: ['zip'] }],
		});
		if (r.canceled || !r.filePath) return null;
		await this.run(`Copiando respaldo de ${info.name}`, () =>
			fsp.copyFile(path.join(bdir, `${version}.zip`), r.filePath),
		);
		this.notice({
			type: 'success',
			title: 'Respaldo copiado',
			message: `${r.filePath}\nSe puede importar en cualquier Local arrastrándolo a la ventana.`,
		});
		return r.filePath;
	}

	async importZip(): Promise<void> {
		const { dialog } = this.electron;
		const pick = await dialog.showOpenDialog(this.win(), {
			title: 'Importar un sitio exportado de Local (.zip)',
			properties: ['openFile'],
			filters: [{ name: 'ZIP', extensions: ['zip'] }],
		});
		if (pick.canceled || !pick.filePaths?.length) return;
		const zip: string = pick.filePaths[0];
		await this.run('Importando ZIP', async () => {
			const r = await downloadFromZip(this.ctx(), zip, this.state.settings.sitesRoot);
			this.notice({
				type: 'success',
				title: 'Sitio importado',
				message: `${r.site.name} → ${r.dir}`,
			});
		});
	}

	async bringBack(siteIds: string[], makeBackup: boolean): Promise<void> {
		await this.run('Regresando sitios a este PC', async () => {
			const ok: string[] = [];
			const errors: string[] = [];
			for (const id of siteIds) {
				try {
					const r = await bringBackSite(this.ctx(), id, this.state.settings.sitesRoot);
					ok.push(`${r.name} → ${r.dest} (${r.tables} tablas)`);
					this.cache.delete(id);
					if (makeBackup && this.root) {
						try {
							await this.doBackup(getSite(id));
						} catch (e) {
							errors.push(errorMessage(e));
						}
					}
				} catch (e) {
					errors.push(errorMessage(e));
				}
			}
			this.report('Sitios regresados a este PC', ok, errors);
			if (ok.length) {
				this.notice({
					type: 'info',
					title: 'Las copias viejas no se borraron',
					message: `Las carpetas del disco quedaron como *${RETURNED}<fecha>. Cuando compruebes que los sitios funcionan, bórralas en "Limpieza".`,
				});
			}
		});
	}

	/** Manda a la papelera elementos de limpieza. Devuelve los que no se pudieron mandar. */
	async cleanup(paths: string[], permanent: boolean): Promise<string[]> {
		const allowed = new Set((await this.cleanupItems()).map((i) => i.path));
		const failed: string[] = [];
		await this.run('Limpiando', async () => {
			const sites = Object.values(getSites()) as AnySite[];
			for (const p of paths) {
				if (!allowed.has(p)) continue;
				// nunca borrar algo que use un sitio
				let inUse = sites.some((s) => isInside(sitePath(s), p));
				for (const s of sites) {
					const d = mysqlDataDir(s);
					if (samePath(d, p)) inUse = true;
					if (await isLink(d)) {
						const t = await linkTarget(d);
						if (t && isInside(t, p)) inUse = true;
					}
				}
				if (inUse) {
					this.notice({
						type: 'warning',
						title: 'No se borró',
						message: `${p} lo usa un sitio de Local.`,
					});
					continue;
				}
				try {
					if (permanent) await fsp.rm(p, { recursive: true, force: true });
					else await this.electron.shell.trashItem(p);
					this.state.removeLeftover(p);
					for (const [id, b] of Object.entries(this.state.legacy.dbBackups)) {
						if (b === p) delete this.state.legacy.dbBackups[id];
					}
				} catch (e) {
					logger().warn(`No se pudo mandar a la papelera ${p}: ${errorMessage(e)}`);
					failed.push(p);
				}
			}
			await this.state.save();
		});
		return failed;
	}

	async repairUrls(siteId: string): Promise<void> {
		const site = getSite(siteId);
		if (!site) throw new Error('Sitio no encontrado.');
		await this.run(`Reparando la dirección de ${site.name}`, async () => {
			const r = await repairSiteUrls(site);
			this.notice({
				type: 'success',
				title: `Dirección de ${site.name} reparada`,
				message: [
					r.wpConfig ? 'wp-config.php: conexión a la base de datos ajustada a este PC.' : '',
					r.from && r.from !== r.to ? `Dirección: ${r.from} → ${r.to}` : `Dirección: ${r.to}`,
				]
					.filter(Boolean)
					.join('\n'),
			});
		});
	}

	async setSettings(s: Partial<Settings>): Promise<void> {
		await this.state.setSettings(s);
		if (s.excludes) this.cache.clear();
		this.emitChanged();
	}

	/* ------------------------------------------------------------ IPC */

	private registerIpc(): void {
		const on = LocalMain.addIpcAsyncListener;
		const { dialog, shell } = this.electron;
		on(IPC.getOverview, () => this.overview());
		on(IPC.chooseFolder, async (title: string) => {
			const r = await dialog.showOpenDialog(this.win(), {
				title,
				properties: ['openDirectory', 'createDirectory'],
			});
			return r.canceled || !r.filePaths?.length ? null : r.filePaths[0];
		});
		on(IPC.createBackupRoot, (root: string, name: string) => this.createRoot(root, name));
		on(IPC.compare, () => this.compare());
		on(IPC.apply, (items: DecisionItem[]) => this.apply(items));
		on(IPC.backup, (ids: string[]) => this.backup(ids));
		on(IPC.restore, (id: string, v: VersionName) => this.restore(id, v));
		on(IPC.download, (dir: string, v: VersionName) => this.download(dir, v));
		on(IPC.exportCopy, (dir: string, v: VersionName) => this.exportCopy(dir, v));
		on(IPC.importZip, () => this.importZip());
		on(IPC.bringBack, (ids: string[], mk: boolean) => this.bringBack(ids, mk));
		on(IPC.cleanup, (paths: string[], permanent: boolean) => this.cleanup(paths, permanent));
		on(IPC.dismissReview, () => this.dismissReview());
		on(IPC.setSettings, (s: Partial<Settings>) => this.setSettings(s));
		on(IPC.openPath, (p: string) => shell.openPath(p));
		on(IPC.repairUrls, (id: string) => this.repairUrls(id));
	}

	/** Entrada en el menú de la aplicación. */
	static addMenu(): void {
		const item = {
			label: 'Respaldos en disco…',
			click: () => LocalMain.sendIPCEvent('goToRoute', ADDON_ROUTE),
		};
		// biome-ignore lint/suspicious/noExplicitAny: plantilla de menú de Electron
		LocalMain.HooksMain.addFilter('appMenu', (menus: any[]) => {
			const file = menus.find((m) => m && m.label === 'File');
			if (file && Array.isArray(file.submenu)) {
				file.submenu = [...file.submenu, { type: 'separator' }, item];
				return menus;
			}
			return [...menus, { label: 'Respaldos', submenu: [item] }];
		});
	}
}
