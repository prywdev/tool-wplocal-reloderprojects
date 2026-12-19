/**
 * Avisos fuera del panel: un resumen encima de la lista de sitios y un aviso en la página de cada
 * sitio cuando su copia en Local y su respaldo en el disco no coinciden.
 */
import { Button } from '@getflywheel/local-components';
import React, { useCallback, useEffect, useState } from 'react';
import type { Overview, SiteRow, SiteStatus } from '../shared/types';
import { api, errMsg, fmtDate, goToPanel, onChanged } from './api';

const OUTDATED: SiteStatus[] = ['local-changed', 'backup-newer', 'differs'];

const COLORS = {
	ok: '#51bb7b',
	warn: '#e0a100',
	info: '#2f7de1',
	off: '#888',
};

/** Resumen del addon, compartido por todos los avisos. */
function useOverview(): Overview | null {
	const [ov, setOv] = useState<Overview | null>(null);
	const refresh = useCallback(async () => {
		try {
			setOv(await api.overview());
		} catch {
			/* el main todavía no está listo */
		}
	}, []);
	useEffect(() => {
		void refresh();
		const off = onChanged(() => void refresh());
		const t = setInterval(() => void refresh(), 60000);
		return () => {
			off();
			clearInterval(t);
		};
	}, [refresh]);
	return ov;
}

/* ---------------------------------------------------------------- barra lateral */

export function SidebarAlert(): React.ReactElement | null {
	const ov = useOverview();
	if (!ov) return null;

	const outdated = ov.rows.filter((r) => r.localPath && OUTDATED.includes(r.status));
	const noBackup = ov.rows.filter((r) => r.status === 'no-backup');
	const onlyDisk = ov.rows.filter((r) => r.status === 'only-disk');
	const onDisk = ov.rows.filter((r) => r.livesOnDisk && r.localPath);

	let color = COLORS.ok;
	let icon = '✓';
	let title = 'Respaldos al día';
	let detail: string | null = null;

	if (ov.busy) {
		color = COLORS.info;
		icon = '⏳';
		title = ov.busy;
	} else if (onDisk.length) {
		color = COLORS.warn;
		icon = '⚠';
		title = `${onDisk.length} sitio(s) viven en el disco`;
		detail = 'Regrésalos a este PC';
	} else if (!ov.backupRoot) {
		color = COLORS.off;
		icon = '💾';
		title = 'Disco de respaldos no conectado';
	} else if (outdated.length) {
		color = COLORS.warn;
		icon = '⚠';
		title = `${outdated.length} sitio(s) desactualizados con el respaldo`;
		detail = outdated.map((r) => r.name).join(', ');
	} else if (noBackup.length) {
		color = COLORS.warn;
		icon = '⚠';
		title = `${noBackup.length} sitio(s) sin respaldo`;
		detail = noBackup.map((r) => r.name).join(', ');
	} else if (onlyDisk.length) {
		color = COLORS.info;
		icon = 'ℹ';
		title = `${onlyDisk.length} sitio(s) en el disco que no están en este PC`;
	}

	return (
		<div style={{ padding: '6px 12px 4px' }}>
			<button
				type="button"
				onClick={goToPanel}
				title="Abrir Respaldos en disco"
				style={{
					display: 'block',
					width: '100%',
					textAlign: 'left',
					cursor: 'pointer',
					background: `${color}1f`,
					border: `1px solid ${color}66`,
					borderLeft: `4px solid ${color}`,
					borderRadius: 6,
					padding: '6px 10px',
					color: 'inherit',
					fontSize: 12,
					lineHeight: 1.35,
				}}
			>
				<div style={{ fontWeight: 600 }}>
					<span style={{ color, marginRight: 6 }}>{icon}</span>
					{title}
				</div>
				{detail && (
					<div
						style={{
							opacity: 0.75,
							marginTop: 2,
							whiteSpace: 'nowrap',
							overflow: 'hidden',
							textOverflow: 'ellipsis',
						}}
					>
						{detail}
					</div>
				)}
				<div style={{ opacity: 0.6, marginTop: 2 }}>Respaldos en disco ›</div>
			</button>
		</div>
	);
}

/* ---------------------------------------------------------------- página del sitio */

function message(r: SiteRow): string {
	const when = r.actual ? `${fmtDate(r.actual.createdAt)} en ${r.actual.host}` : '';
	switch (r.status) {
		case 'local-changed':
			return `Este sitio cambió desde su último respaldo (${when}).`;
		case 'backup-newer':
			return `El disco tiene una versión más nueva de este sitio (${when}).`;
		case 'differs':
			return `Este sitio y su respaldo son diferentes (respaldo: ${when}).`;
		case 'no-backup':
			return 'Este sitio todavía no tiene respaldo en el disco.';
		default:
			return '';
	}
}

export function SiteAlert({ siteId }: { siteId: string }): React.ReactElement | null {
	const ov = useOverview();
	const [err, setErr] = useState<string | null>(null);
	if (!ov) return null;
	const r = ov.rows.find((x) => x.siteId === siteId && x.localPath);
	if (!r || !ov.backupRoot || r.livesOnDisk) return null;
	if (!OUTDATED.includes(r.status) && r.status !== 'no-backup') return null;

	const busy = !!ov.busy;
	const act = async (fn: () => Promise<unknown>) => {
		setErr(null);
		try {
			await fn();
		} catch (e) {
			setErr(errMsg(e));
		}
	};
	const backup = () => act(() => api.backup([siteId]));
	const restore = () => {
		if (
			window.confirm(
				`"${r.name}" se reemplazará por el respaldo del disco. Cómo está ahora se guarda aparte por si acaso. ¿Continuar?`,
			)
		)
			void act(() => api.restore(siteId, 'actual'));
	};

	const color =
		r.status === 'no-backup' ? COLORS.warn : r.status === 'backup-newer' ? '#8e5bd6' : COLORS.warn;
	const btn = { fontSize: 12, padding: '4px 10px' };
	return (
		<div
			key="lps-site-alert"
			style={{
				margin: '12px 20px 0',
				padding: '8px 12px',
				borderRadius: 6,
				background: `${color}1f`,
				border: `1px solid ${color}66`,
				borderLeft: `4px solid ${color}`,
				display: 'flex',
				alignItems: 'center',
				gap: 10,
				flexWrap: 'wrap',
				fontSize: 13,
			}}
		>
			<span style={{ color, fontWeight: 700 }}>⚠</span>
			<span style={{ flex: '1 1 260px' }}>
				{message(r)}
				{err && <div style={{ color: '#d64541', fontSize: 12 }}>{err}</div>}
			</span>
			{(r.status === 'local-changed' || r.status === 'differs' || r.status === 'no-backup') && (
				<Button style={btn} disabled={busy} onClick={backup}>
					{r.status === 'no-backup' ? 'Respaldar' : 'Actualizar el respaldo'}
				</Button>
			)}
			{(r.status === 'backup-newer' || r.status === 'differs') && (
				<Button style={btn} disabled={busy} onClick={restore}>
					Actualizar el sitio con el respaldo
				</Button>
			)}
			<button
				type="button"
				onClick={goToPanel}
				style={{
					background: 'none',
					border: 'none',
					color: '#2f7de1',
					cursor: 'pointer',
					fontSize: 12,
				}}
			>
				Detalles
			</button>
		</div>
	);
}
