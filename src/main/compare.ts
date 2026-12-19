/**
 * Decide el estado de un sitio de este PC frente a su respaldo en el disco.
 */
import type { BackupInfo, Decision, SiteStatus } from '../shared/types';

export interface CompareResult {
	status: SiteStatus;
	suggested: Decision;
	note?: string;
}

function who(b: BackupInfo): string {
	return `${new Date(b.createdAt).toLocaleString()} en ${b.host}`;
}

/** Decide el estado de un sitio de Local frente a su respaldo. */
export function classify(
	print: { filesFp: string; dbHash: string },
	actual: BackupInfo | null,
	synced: { versionId: string; filesFp: string; dbHash: string } | undefined,
): CompareResult {
	if (!actual) return { status: 'no-backup', suggested: 'backup' };
	const equalsBackup = print.filesFp === actual.filesFp && print.dbHash === actual.dbHash;
	if (equalsBackup) return { status: 'same', suggested: 'skip' };
	if (!synced) {
		return {
			status: 'differs',
			suggested: 'skip',
			note: `Este PC nunca se sincronizó con este respaldo (${who(actual)}).`,
		};
	}
	const localChanged = print.filesFp !== synced.filesFp || print.dbHash !== synced.dbHash;
	const what =
		print.filesFp !== synced.filesFp && print.dbHash !== synced.dbHash
			? 'archivos y base de datos'
			: print.filesFp !== synced.filesFp
				? 'archivos'
				: 'base de datos';
	if (synced.versionId === actual.versionId) {
		return localChanged
			? { status: 'local-changed', suggested: 'backup', note: `Cambió en este PC: ${what}.` }
			: { status: 'same', suggested: 'skip' };
	}
	if (!localChanged) {
		return {
			status: 'backup-newer',
			suggested: 'restore',
			note: `El respaldo es más nuevo (${who(actual)}).`,
		};
	}
	return {
		status: 'differs',
		suggested: 'skip',
		note: `Cambió en este PC (${what}) y el respaldo también (${who(actual)}).`,
	};
}
