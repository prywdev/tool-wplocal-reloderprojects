/**
 * Tipos compartidos entre el proceso main y el renderer (v2: el disco es un disco de respaldos).
 */

export const IPC = {
	getOverview: 'lps:get-overview',
	chooseFolder: 'lps:choose-folder',
	chooseFile: 'lps:choose-file',
	createBackupRoot: 'lps:create-backup-root',
	compare: 'lps:compare',
	apply: 'lps:apply',
	backup: 'lps:backup',
	restore: 'lps:restore',
	download: 'lps:download',
	exportCopy: 'lps:export-copy',
	importZip: 'lps:import-zip',
	bringBack: 'lps:bring-back',
	cleanup: 'lps:cleanup',
	dismissReview: 'lps:dismiss-review',
	setSettings: 'lps:set-settings',
	openPath: 'lps:open-path',
	repairUrls: 'lps:repair-urls',
	/* eventos main → renderer */
	progress: 'lps:progress',
	changed: 'lps:changed',
	notice: 'lps:notice',
} as const;

export const ADDON_ROUTE = '/main/local-portable-sites';

export interface Settings {
	/** Carpeta de este PC donde se bajan los sitios y adonde regresan los que vivían en el disco. */
	sitesRoot: string;
	/** Patrones (estilo glob, relativos a la carpeta del sitio) que no entran en el respaldo. */
	excludes: string[];
	/** Comparar automáticamente al conectar el disco. */
	autoCompare: boolean;
}

export type SiteStatus =
	| 'unknown' // aún no se comparó
	| 'same' // igual al respaldo
	| 'local-changed' // cambió en este PC desde el último respaldo/restauración
	| 'backup-newer' // el respaldo es más nuevo (hecho en otro PC o después)
	| 'differs' // ambos cambiaron, o nunca se sincronizó en este PC
	| 'only-disk' // está en el disco pero no en Local
	| 'no-backup' // está en Local pero no en el disco
	| 'damaged'; // la carpeta del sitio no existe o está incompleta

export type Decision = 'restore' | 'backup' | 'download' | 'skip';

export interface BackupInfo {
	format: 1;
	versionId: string;
	basedOn: string | null;
	siteId: string;
	name: string;
	domain: string;
	folder: string;
	createdAt: string;
	host: string;
	filesFp: string;
	dbHash: string;
	files: number;
	bytes: number;
	zipBytes: number;
	php: string | null;
	mysql: string | null;
}

export interface SiteRow {
	key: string; // siteId (o carpeta del disco si no hay id)
	siteId: string | null;
	name: string;
	domain: string | null;
	/** carpeta del sitio en este PC (null si no está en Local) */
	localPath: string | null;
	running: boolean;
	/** v1: el sitio todavía vive en el disco (ruta en el disco o BD enlazada al disco) */
	livesOnDisk: boolean;
	/** carpeta del sitio dentro del disco de respaldos */
	backupDir: string | null;
	actual: BackupInfo | null;
	anterior: BackupInfo | null;
	status: SiteStatus;
	suggested: Decision;
	checkedAt: string | null;
	note?: string;
	/** carpeta "antes de restaurar" que se puede borrar */
	preRestore?: string | null;
}

export interface BackupRootView {
	libraryId: string;
	name: string;
	root: string;
	drive: string;
	freeBytes: number | null;
	usedBytes: number;
}

export interface CleanupItem {
	path: string;
	kind: 'returned' | 'db-backup' | 'pre-restore' | 'failed';
	label: string;
	bytes: number | null;
}

export interface Overview {
	busy: string | null;
	settings: Settings;
	hostname: string;
	backupRoot: BackupRootView | null;
	/** bibliotecas v1 (sitios que viven en el disco) detectadas */
	legacyRoots: string[];
	rows: SiteRow[];
	/** hay diferencias por revisar tras conectar el disco */
	reviewPending: boolean;
	cleanup: CleanupItem[];
}

export interface ProgressEvent {
	label: string;
	detail?: string;
	percent?: number | null;
	done?: boolean;
}

export interface NoticeEvent {
	type: 'info' | 'success' | 'warning' | 'error';
	title: string;
	message: string;
}

export interface DecisionItem {
	key: string;
	decision: Decision;
}
