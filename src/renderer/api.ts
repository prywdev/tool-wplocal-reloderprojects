import * as LocalRenderer from '@getflywheel/local/renderer';
import { ipcRenderer } from 'electron';
import {
	ADDON_ROUTE,
	type DecisionItem,
	IPC,
	type NoticeEvent,
	type Overview,
	type ProgressEvent,
	type Settings,
} from '../shared/types';

const call = <T = unknown>(channel: string, ...args: unknown[]) =>
	LocalRenderer.ipcAsync(channel, ...args) as Promise<T>;

export type Version = 'actual' | 'anterior';

export const api = {
	overview: () => call<Overview>(IPC.getOverview),
	chooseFolder: (title: string) => call<string | null>(IPC.chooseFolder, title),
	createBackupRoot: (root: string, name: string) => call(IPC.createBackupRoot, root, name),
	compare: () => call(IPC.compare),
	apply: (items: DecisionItem[]) => call(IPC.apply, items),
	backup: (siteIds: string[]) => call(IPC.backup, siteIds),
	restore: (siteId: string, v: Version) => call(IPC.restore, siteId, v),
	download: (backupDir: string, v: Version) => call(IPC.download, backupDir, v),
	exportCopy: (backupDir: string, v: Version) => call<string | null>(IPC.exportCopy, backupDir, v),
	importZip: () => call(IPC.importZip),
	bringBack: (siteIds: string[], makeBackup: boolean) => call(IPC.bringBack, siteIds, makeBackup),
	cleanup: (paths: string[], permanent: boolean) => call<string[]>(IPC.cleanup, paths, permanent),
	dismissReview: () => call(IPC.dismissReview),
	setSettings: (s: Partial<Settings>) => call(IPC.setSettings, s),
	openPath: (p: string) => call(IPC.openPath, p),
	repairUrls: (siteId: string) => call(IPC.repairUrls, siteId),
};

export function goToPanel(): void {
	LocalRenderer.sendIPCEvent('goToRoute', ADDON_ROUTE);
}

type Unsub = () => void;

export function onProgress(cb: (p: ProgressEvent) => void): Unsub {
	const h = (_e: unknown, p: ProgressEvent) => cb(p);
	ipcRenderer.on(IPC.progress, h);
	return () => ipcRenderer.removeListener(IPC.progress, h);
}

export function onChanged(cb: () => void): Unsub {
	const h = () => cb();
	ipcRenderer.on(IPC.changed, h);
	return () => ipcRenderer.removeListener(IPC.changed, h);
}

export function onNotice(cb: (n: NoticeEvent) => void): Unsub {
	const h = (_e: unknown, n: NoticeEvent) => cb(n);
	ipcRenderer.on(IPC.notice, h);
	return () => ipcRenderer.removeListener(IPC.notice, h);
}

export function errMsg(e: unknown): string {
	const m = e instanceof Error ? e.message : String(e);
	// ipcAsync envuelve los errores: deja sólo el mensaje útil
	return m.replace(/^Error invoking remote method '[^']+': /, '').replace(/^Error: /, '');
}

export function fmtDate(iso: string | null | undefined): string {
	if (!iso) return '—';
	return new Date(iso).toLocaleString();
}

export function fmtBytes(n: number | null | undefined): string {
	if (n == null) return '—';
	if (n < 1024) return `${n} B`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let v = n / 1024;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v.toFixed(1)} ${units[i]}`;
}
