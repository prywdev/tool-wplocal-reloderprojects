/**
 * Estado propio de ESTE PC (se guarda en %APPDATA%\Local\local-portable-state.json).
 *
 * v2: por cada sitio se recuerda la última versión del disco con la que este PC quedó igual
 * (porque la respaldó, la restauró o comprobó que coincidían), junto con la huella local de ese momento.
 * Los datos de la v1 (sitios que vivían en el disco) se conservan en `legacy` para la transición.
 */
import os from 'node:os';
import path from 'node:path';
import type { Settings } from '../shared/types';
import { readJson, writeJsonAtomic } from './fsutil';

export interface SyncedSite {
	versionId: string;
	/** huella de archivos de ESTE PC en ese momento */
	filesFp: string;
	dbHash: string;
	at: string;
}

export interface LegacyOriginal {
	siteId: string;
	name: string;
	originalPath: string;
	renamedTo: string;
	at: string;
}

export interface LegacyData {
	libraries: Record<string, { root: string; name: string; lastSeenAt?: string }>;
	migratedOriginals: LegacyOriginal[];
	/** carpetas data.bak-* de C: creadas por la v1 */
	dbBackups: Record<string, string>;
}

export interface StateData {
	version: 2;
	settings: Settings;
	backupRoots: Record<string, { root: string; name: string; lastSeenAt: string }>;
	synced: Record<string, SyncedSite>;
	legacy: LegacyData;
	/** carpetas creadas por el addon que se pueden limpiar (antes-restaurar, regresado, fallido) */
	leftovers: string[];
}

export const DEFAULT_EXCLUDES = [
	'app/public/wp-content/cache/**',
	'app/public/wp-content/upgrade/**',
	'app/public/wp-content/ai1wm-backups/**',
	'app/public/wp-content/updraft/**',
	'app/public/wp-content/backups-dup-lite/**',
	'app/public/wp-content/backup-db/**',
	'**/*.log',
	'**/Thumbs.db',
	'**/.DS_Store',
	'logs/**',
];

export function defaultSettings(): Settings {
	return {
		sitesRoot: path.join(os.homedir(), 'Local Sites'),
		excludes: [...DEFAULT_EXCLUDES],
		autoCompare: true,
	};
}

function emptyState(): StateData {
	return {
		version: 2,
		settings: defaultSettings(),
		backupRoots: {},
		synced: {},
		legacy: { libraries: {}, migratedOriginals: [], dbBackups: {} },
		leftovers: [],
	};
}

// biome-ignore lint/suspicious/noExplicitAny: el archivo puede venir de la v1
type AnyRaw = Record<string, any>;

/** Convierte un estado v1 (o v2) al esquema v2. Exportada para pruebas. */
export function migrateState(raw: AnyRaw | null): { data: StateData; sitesRootKnown: boolean } {
	const data = emptyState();
	if (!raw) return { data, sitesRootKnown: false };
	if (raw.version === 2) {
		return {
			data: {
				...data,
				...raw,
				settings: { ...data.settings, ...(raw.settings ?? {}) },
				backupRoots: raw.backupRoots ?? {},
				synced: raw.synced ?? {},
				legacy: { ...data.legacy, ...(raw.legacy ?? {}) },
				leftovers: raw.leftovers ?? [],
			} as StateData,
			sitesRootKnown: true,
		};
	}
	// v1
	data.legacy.libraries = raw.libraries ?? {};
	data.legacy.migratedOriginals = raw.migratedOriginals ?? [];
	for (const [id, s] of Object.entries<AnyRaw>(raw.sites ?? {})) {
		if (s?.localDbBackup) data.legacy.dbBackups[id] = s.localDbBackup;
	}
	// Carpeta de sitios de este PC: donde estaban los originales antes de moverlos al disco.
	const orig = data.legacy.migratedOriginals[0]?.originalPath;
	if (orig) data.settings.sitesRoot = path.dirname(path.normalize(orig));
	return { data, sitesRootKnown: !!orig };
}

export class PortableState {
	private data: StateData = emptyState();
	readonly file: string;
	/** true si la carpeta de sitios ya fue decidida (por la v1 o por el usuario) */
	sitesRootKnown = false;

	constructor(userDataPath: string) {
		this.file = path.join(userDataPath, 'local-portable-state.json');
	}

	async load(): Promise<void> {
		const raw = await readJson<AnyRaw>(this.file);
		const { data, sitesRootKnown } = migrateState(raw);
		this.data = data;
		this.sitesRootKnown = sitesRootKnown;
		if (raw && raw.version !== 2) {
			// copia del estado v1 antes de reescribirlo
			await writeJsonAtomic(`${this.file}.v1.bak`, raw).catch(() => undefined);
			await this.save();
		}
	}

	async save(): Promise<void> {
		await writeJsonAtomic(this.file, this.data);
	}

	get settings(): Settings {
		return this.data.settings;
	}

	async setSettings(s: Partial<Settings>): Promise<void> {
		this.data.settings = { ...this.data.settings, ...s };
		if (s.sitesRoot) this.sitesRootKnown = true;
		await this.save();
	}

	get backupRoots() {
		return this.data.backupRoots;
	}

	rememberBackupRoot(id: string, root: string, name: string): void {
		this.data.backupRoots[id] = { root, name, lastSeenAt: new Date().toISOString() };
	}

	get synced() {
		return this.data.synced;
	}

	setSynced(siteId: string, s: Omit<SyncedSite, 'at'>): void {
		this.data.synced[siteId] = { ...s, at: new Date().toISOString() };
	}

	get legacy(): LegacyData {
		return this.data.legacy;
	}

	get leftovers(): string[] {
		return this.data.leftovers;
	}

	addLeftover(p: string): void {
		if (!this.data.leftovers.includes(p)) this.data.leftovers.push(p);
	}

	removeLeftover(p: string): void {
		this.data.leftovers = this.data.leftovers.filter((x) => x !== p);
	}
}
