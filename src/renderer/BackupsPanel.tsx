import {
	Button,
	Checkbox,
	PrimaryButton,
	ProgressBar,
	Switch,
	Text,
	Title,
} from '@getflywheel/local-components';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
	CleanupItem,
	Decision,
	NoticeEvent,
	Overview,
	ProgressEvent,
	SiteRow,
	SiteStatus,
} from '../shared/types';
import { api, errMsg, fmtBytes, fmtDate, onChanged, onNotice, onProgress } from './api';

/* ---------------------------------------------------------------- estilos */

const S = {
	page: { flex: '1', overflowY: 'auto', padding: '22px 28px 60px' } as React.CSSProperties,
	section: {
		border: '1px solid rgba(128,128,128,0.25)',
		borderRadius: 8,
		padding: '14px 16px',
		marginBottom: 16,
	} as React.CSSProperties,
	row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } as React.CSSProperties,
	between: {
		display: 'flex',
		alignItems: 'center',
		justifyContent: 'space-between',
		gap: 12,
		flexWrap: 'wrap',
	} as React.CSSProperties,
	table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 } as React.CSSProperties,
	th: {
		textAlign: 'left',
		padding: '6px 8px',
		borderBottom: '1px solid rgba(128,128,128,0.3)',
		fontWeight: 600,
		fontSize: 12,
		opacity: 0.8,
	} as React.CSSProperties,
	td: {
		padding: '8px',
		borderBottom: '1px solid rgba(128,128,128,0.15)',
		verticalAlign: 'middle',
	} as React.CSSProperties,
	muted: { opacity: 0.65, fontSize: 12 } as React.CSSProperties,
	input: {
		padding: '6px 8px',
		borderRadius: 4,
		border: '1px solid rgba(128,128,128,0.4)',
		background: 'transparent',
		color: 'inherit',
	} as React.CSSProperties,
	small: { fontSize: 12, padding: '4px 10px', whiteSpace: 'nowrap' } as React.CSSProperties,
	link: {
		background: 'none',
		border: 'none',
		color: '#2f7de1',
		cursor: 'pointer',
		padding: 0,
		fontSize: 12,
	} as React.CSSProperties,
	overlay: {
		position: 'fixed',
		inset: 0,
		background: 'rgba(0,0,0,0.45)',
		zIndex: 1000,
		display: 'flex',
		alignItems: 'center',
		justifyContent: 'center',
	} as React.CSSProperties,
	modal: {
		background: 'var(--color-background, #fff)',
		color: 'inherit',
		borderRadius: 10,
		padding: '20px 24px',
		width: 'min(900px, 92vw)',
		maxHeight: '85vh',
		overflowY: 'auto',
		boxShadow: '0 10px 40px rgba(0,0,0,0.35)',
	} as React.CSSProperties,
};

const STATUS: Record<SiteStatus, { label: string; color: string }> = {
	unknown: { label: 'Sin comparar', color: '#888' },
	same: { label: 'Al día', color: '#51bb7b' },
	'local-changed': { label: 'Cambios en este PC', color: '#2f7de1' },
	'backup-newer': { label: 'Respaldo más nuevo', color: '#8e5bd6' },
	differs: { label: 'Diferentes', color: '#d4a017' },
	'only-disk': { label: 'Solo en el disco', color: '#2a9d8f' },
	'no-backup': { label: 'Sin respaldo', color: '#e06c3c' },
	damaged: { label: 'No disponible', color: '#d64541' },
};

const DECISIONS: Record<Decision, string> = {
	restore: 'Actualizar el sitio con el respaldo',
	backup: 'Actualizar el respaldo',
	download: 'Bajar a este PC',
	skip: 'Ahora no',
};

function optionsFor(r: SiteRow): Decision[] {
	if (r.status === 'only-disk') return ['download', 'skip'];
	if (r.status === 'no-backup') return ['backup', 'skip'];
	if (r.livesOnDisk) return ['backup', 'skip'];
	return ['restore', 'backup', 'skip'];
}

function Pill({ color, children }: { color: string; children: React.ReactNode }) {
	return (
		<span
			style={{
				display: 'inline-block',
				padding: '1px 8px',
				borderRadius: 10,
				fontSize: 11,
				fontWeight: 600,
				color: '#fff',
				background: color,
				whiteSpace: 'nowrap',
			}}
		>
			{children}
		</span>
	);
}

const NOTICE_COLORS: Record<NoticeEvent['type'], string> = {
	info: '#2f7de1',
	success: '#51bb7b',
	warning: '#d4a017',
	error: '#d64541',
};

type Act = (fn: () => Promise<unknown>) => Promise<void>;

/* ---------------------------------------------------------------- menú "⋯" */

interface MenuItem {
	label: string;
	onClick: () => void;
	disabled?: boolean;
	danger?: boolean;
}

function MoreMenu({ items, label = '⋯' }: { items: MenuItem[]; label?: string }) {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const close = (e: MouseEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
		};
		document.addEventListener('mousedown', close);
		return () => document.removeEventListener('mousedown', close);
	}, [open]);
	if (!items.length) return null;
	return (
		<div ref={ref} style={{ position: 'relative', display: 'inline-block' }}>
			<Button
				style={{ ...S.small, minWidth: 34 }}
				onClick={() => setOpen((o) => !o)}
				title="Más opciones"
			>
				{label}
			</Button>
			{open && (
				<div
					style={{
						position: 'absolute',
						right: 0,
						top: 'calc(100% + 4px)',
						zIndex: 50,
						minWidth: 240,
						background: 'var(--color-background, #fff)',
						border: '1px solid rgba(128,128,128,0.35)',
						borderRadius: 6,
						boxShadow: '0 6px 20px rgba(0,0,0,0.25)',
						padding: 4,
					}}
				>
					{items.map((it) => (
						<button
							type="button"
							key={it.label}
							disabled={it.disabled}
							onClick={() => {
								setOpen(false);
								it.onClick();
							}}
							style={{
								display: 'block',
								width: '100%',
								textAlign: 'left',
								background: 'none',
								border: 'none',
								color: it.danger ? NOTICE_COLORS.error : 'inherit',
								padding: '7px 10px',
								fontSize: 13,
								borderRadius: 4,
								cursor: it.disabled ? 'default' : 'pointer',
								opacity: it.disabled ? 0.45 : 1,
							}}
							onMouseEnter={(e) => {
								if (!it.disabled) e.currentTarget.style.background = 'rgba(128,128,128,0.15)';
							}}
							onMouseLeave={(e) => {
								e.currentTarget.style.background = 'none';
							}}
						>
							{it.label}
						</button>
					))}
				</div>
			)}
		</div>
	);
}

/* ---------------------------------------------------------------- panel */

export default function BackupsPanel(): React.ReactElement {
	const [ov, setOv] = useState<Overview | null>(null);
	const [progress, setProgress] = useState<ProgressEvent | null>(null);
	const [notices, setNotices] = useState<Array<NoticeEvent & { key: number }>>([]);
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		try {
			setOv(await api.overview());
		} catch (e) {
			setError(errMsg(e));
		}
	}, []);

	useEffect(() => {
		void refresh();
		const offs = [
			onChanged(() => void refresh()),
			onProgress((p) => setProgress(p.done ? null : p)),
			onNotice((n) =>
				setNotices((list) => [{ ...n, key: Date.now() + Math.random() }, ...list].slice(0, 4)),
			),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [refresh]);

	const act: Act = useCallback(
		async (fn) => {
			setError(null);
			try {
				await fn();
			} catch (e) {
				setError(errMsg(e));
			} finally {
				void refresh();
			}
		},
		[refresh],
	);

	if (!ov) {
		return (
			<div style={S.page}>
				<Title size="l">Respaldos en disco</Title>
				<Text>{error ?? 'Cargando…'}</Text>
			</div>
		);
	}

	const busy = !!ov.busy;
	const onDisk = ov.rows.filter((r) => r.livesOnDisk && r.localPath);

	return (
		<div style={S.page}>
			<Title size="l" style={{ marginBottom: 4 }}>
				Respaldos en disco
			</Title>
			<Text style={{ ...S.muted, marginBottom: 16 }}>
				El disco guarda 2 versiones de cada sitio (la actual y la anterior). Este PC:{' '}
				<b>{ov.hostname}</b>
			</Text>

			{(progress || ov.busy) && (
				<div style={S.section}>
					<Text>
						<b>{progress?.label ?? ov.busy}</b>
						{progress?.detail ? ` — ${progress.detail}` : ''}
					</Text>
					<div style={{ marginTop: 8 }}>
						<ProgressBar progress={progress?.percent ?? 100} stripes={progress?.percent == null} />
					</div>
				</div>
			)}

			{error && (
				<div style={{ ...S.section, borderColor: NOTICE_COLORS.error }}>
					<Text style={{ color: NOTICE_COLORS.error, whiteSpace: 'pre-wrap' }}>{error}</Text>
				</div>
			)}

			{notices.map((n) => (
				<div
					key={n.key}
					style={{
						...S.section,
						marginBottom: 8,
						padding: '8px 12px',
						borderLeft: `4px solid ${NOTICE_COLORS[n.type]}`,
					}}
				>
					<div style={S.between}>
						<b>{n.title}</b>
						<button
							type="button"
							style={{ ...S.link, color: 'inherit', fontSize: 16, opacity: 0.6 }}
							title="Cerrar"
							onClick={() => setNotices((l) => l.filter((x) => x.key !== n.key))}
						>
							×
						</button>
					</div>
					{n.message && (
						<div style={{ ...S.muted, whiteSpace: 'pre-wrap', marginTop: 2 }}>{n.message}</div>
					)}
				</div>
			))}

			<DiskSection ov={ov} busy={busy} act={act} />
			{onDisk.length > 0 && <BringBackSection rows={onDisk} ov={ov} busy={busy} act={act} />}
			<SitesSection ov={ov} busy={busy} act={act} />
			{ov.cleanup.length > 0 && <CleanupSection items={ov.cleanup} busy={busy} act={act} />}
			<SettingsSection ov={ov} act={act} />

			{ov.reviewPending && !busy && <ReviewModal ov={ov} act={act} />}
		</div>
	);
}

/* ---------------------------------------------------------------- disco */

function DiskSection({ ov, busy, act }: { ov: Overview; busy: boolean; act: Act }) {
	const [name, setName] = useState('Respaldos Local WP');
	const root = ov.backupRoot;
	if (!root) {
		return (
			<div style={S.section}>
				<Title size="m">Disco de respaldos</Title>
				<Text style={{ marginTop: 4 }}>
					No hay ningún disco de respaldos conectado. Si es la primera vez, crea la carpeta de
					respaldos en tu disco externo. Se reconoce en cualquier PC aunque cambie la letra.
				</Text>
				<div style={{ ...S.row, marginTop: 10 }}>
					<input
						style={{ ...S.input, width: 220 }}
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder="Nombre"
					/>
					<PrimaryButton
						disabled={busy}
						onClick={() =>
							act(async () => {
								const dir = await api.chooseFolder(
									'Elige (o crea) la carpeta de respaldos en el disco externo',
								);
								if (dir) await api.createBackupRoot(dir, name);
							})
						}
					>
						Crear carpeta de respaldos…
					</PrimaryButton>
					<MoreMenu
						items={[
							{ label: 'Importar un ZIP de Local…', onClick: () => act(() => api.importZip()) },
						]}
					/>
				</div>
			</div>
		);
	}
	const localIds = ov.rows
		.filter((r) => r.localPath && r.status !== 'damaged' && r.siteId)
		.map((r) => r.siteId as string);
	return (
		<div style={S.section}>
			<div style={S.between}>
				<div>
					<Text>
						<b>{root.name}</b> <span style={S.muted}>· {root.root}</span>
					</Text>
					<div style={S.muted}>
						Respaldos: {fmtBytes(root.usedBytes)} · Libre: {fmtBytes(root.freeBytes)}
					</div>
				</div>
				<div style={S.row}>
					<PrimaryButton style={S.small} disabled={busy} onClick={() => act(() => api.compare())}>
						Comparar
					</PrimaryButton>
					<Button
						style={S.small}
						disabled={busy || !localIds.length}
						onClick={() => act(() => api.backup(localIds))}
					>
						Respaldar todos
					</Button>
					<MoreMenu
						items={[
							{
								label: 'Importar un ZIP de Local…',
								disabled: busy,
								onClick: () => act(() => api.importZip()),
							},
							{
								label: 'Abrir carpeta de respaldos',
								onClick: () => act(() => api.openPath(root.root)),
							},
						]}
					/>
				</div>
			</div>
		</div>
	);
}

/* ---------------------------------------------------------------- transición v1 */

function BringBackSection({
	rows,
	ov,
	busy,
	act,
}: { rows: SiteRow[]; ov: Overview; busy: boolean; act: Act }) {
	const [sel, setSel] = useState<Record<string, boolean>>({});
	const [mk, setMk] = useState(true);
	const checked = (id: string) => sel[id] ?? true;
	const ids = rows.filter((r) => r.siteId && checked(r.siteId)).map((r) => r.siteId as string);
	return (
		<div style={{ ...S.section, borderColor: '#d4a017' }}>
			<Title size="m">Sitios que viven en el disco</Title>
			<Text style={S.muted}>
				Regrésalos a <code>{ov.settings.sitesRoot}</code> para que trabajen desde este PC. La
				carpeta del disco no se borra (queda para Limpieza).
			</Text>
			<div style={{ marginTop: 8 }}>
				{rows.map((r) => (
					<div key={r.key} style={{ ...S.row, padding: '3px 0' }}>
						<Checkbox
							checked={checked(r.siteId as string)}
							onChange={(v: boolean) => setSel((s) => ({ ...s, [r.siteId as string]: v }))}
						/>
						<span>{r.name}</span>
						<span style={S.muted}>{r.localPath}</span>
					</div>
				))}
			</div>
			<div style={{ ...S.row, marginTop: 10 }}>
				<PrimaryButton
					style={S.small}
					disabled={busy || !ids.length}
					onClick={() => {
						if (
							window.confirm(
								`Se regresarán ${ids.length} sitio(s) a ${ov.settings.sitesRoot}. ¿Continuar?`,
							)
						)
							void act(() => api.bringBack(ids, mk && !!ov.backupRoot));
					}}
				>
					Regresar a este PC ({ids.length})
				</PrimaryButton>
				<Checkbox
					checked={mk}
					label="y crear su primer respaldo"
					onChange={(v: boolean) => setMk(v)}
				/>
			</div>
		</div>
	);
}

/* ---------------------------------------------------------------- sitios */

function SitesSection({ ov, busy, act }: { ov: Overview; busy: boolean; act: Act }) {
	const hasRoot = !!ov.backupRoot;

	const restore = (r: SiteRow, v: 'actual' | 'anterior') => {
		const info = v === 'actual' ? r.actual : r.anterior;
		if (!info || !r.siteId) return;
		if (
			window.confirm(
				`"${r.name}" se reemplazará por la versión ${v} del disco (${fmtDate(info.createdAt)}, ${info.host}).\n\nCómo está ahora se guarda aparte por si acaso. ¿Continuar?`,
			)
		)
			void act(() => api.restore(r.siteId as string, v));
	};

	/** Acción principal (un botón) y el resto en el menú "⋯". */
	const actionsFor = (r: SiteRow): { main: MenuItem | null; more: MenuItem[] } => {
		const local = !!r.localPath && !!r.siteId && r.status !== 'damaged';
		const canRestore = local && !r.livesOnDisk;
		const all: Record<string, MenuItem | null> = {
			backup: local
				? {
						label: r.actual ? 'Actualizar respaldo' : 'Respaldar',
						disabled: busy || !hasRoot,
						onClick: () => act(() => api.backup([r.siteId as string])),
					}
				: null,
			restore:
				canRestore && r.actual
					? {
							label: 'Actualizar sitio con el respaldo',
							disabled: busy,
							onClick: () => restore(r, 'actual'),
						}
					: null,
			previous:
				canRestore && r.anterior
					? {
							label: 'Volver a la versión anterior',
							disabled: busy,
							onClick: () => restore(r, 'anterior'),
						}
					: null,
			download:
				!r.localPath && r.backupDir && r.actual
					? {
							label: 'Bajar a este PC',
							disabled: busy,
							onClick: () => act(() => api.download(r.backupDir as string, 'actual')),
						}
					: null,
			export:
				r.backupDir && r.actual
					? {
							label: 'Copiar respaldo a…',
							disabled: busy,
							onClick: () => act(() => api.exportCopy(r.backupDir as string, 'actual')),
						}
					: null,
			openBackup: r.backupDir
				? {
						label: 'Abrir carpeta del respaldo',
						onClick: () => act(() => api.openPath(r.backupDir as string)),
					}
				: null,
			repair: local
				? {
						label: 'Reparar dirección del sitio (URL)',
						disabled: busy,
						onClick: () => act(() => api.repairUrls(r.siteId as string)),
					}
				: null,
			openSite: r.localPath
				? {
						label: 'Abrir carpeta del sitio',
						onClick: () => act(() => api.openPath(r.localPath as string)),
					}
				: null,
		};
		const mainKey =
			r.status === 'only-disk'
				? 'download'
				: r.status === 'backup-newer' && canRestore
					? 'restore'
					: 'backup';
		const main = all[mainKey] ?? null;
		const more = Object.entries(all)
			.filter(([k, v]) => k !== mainKey && v)
			.map(([, v]) => v as MenuItem);
		return { main, more };
	};

	return (
		<div style={S.section}>
			<Title size="m" style={{ marginBottom: 6 }}>
				Sitios
			</Title>
			<table style={S.table}>
				<thead>
					<tr>
						<th style={S.th}>Sitio</th>
						<th style={S.th}>Estado</th>
						<th style={S.th}>Respaldo en el disco</th>
						<th style={{ ...S.th, textAlign: 'right' }} />
					</tr>
				</thead>
				<tbody>
					{ov.rows.map((r) => {
						const { main, more } = actionsFor(r);
						return (
							<tr key={r.key}>
								<td style={S.td} title={r.localPath ?? r.backupDir ?? ''}>
									<b>{r.name}</b> {r.running && <Pill color="#51bb7b">Iniciado</Pill>}
									<div style={S.muted}>{r.domain}</div>
								</td>
								<td style={S.td}>
									<Pill color={STATUS[r.status].color}>{STATUS[r.status].label}</Pill>
									{r.livesOnDisk && (
										<>
											{' '}
											<Pill color="#d4a017">Vive en el disco</Pill>
										</>
									)}
									{r.note && (
										<div style={{ ...S.muted, marginTop: 3, maxWidth: 260 }}>{r.note}</div>
									)}
								</td>
								<td style={S.td}>
									{r.actual ? (
										<>
											<div>
												{fmtDate(r.actual.createdAt)} · {fmtBytes(r.actual.zipBytes)}
											</div>
											<div style={S.muted}>
												{r.actual.host}
												{r.anterior ? ` · anterior: ${fmtDate(r.anterior.createdAt)}` : ''}
											</div>
										</>
									) : (
										<span style={S.muted}>—</span>
									)}
								</td>
								<td style={{ ...S.td, textAlign: 'right', whiteSpace: 'nowrap' }}>
									<div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
										{main && (
											<Button style={S.small} disabled={main.disabled} onClick={main.onClick}>
												{main.label}
											</Button>
										)}
										<MoreMenu items={more} />
									</div>
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
			{!ov.rows.length && <Text>No hay sitios en Local ni en el disco.</Text>}
		</div>
	);
}

/* ---------------------------------------------------------------- diálogo de diferencias */

function ReviewModal({ ov, act }: { ov: Overview; act: Act }) {
	const diffs = ov.rows.filter((r) => !['same', 'unknown', 'damaged'].includes(r.status));
	const [choice, setChoice] = useState<Record<string, Decision>>(() =>
		Object.fromEntries(diffs.map((r) => [r.key, r.suggested])),
	);
	const todo = diffs.filter((r) => (choice[r.key] ?? 'skip') !== 'skip').length;
	return (
		<div style={S.overlay}>
			<div style={S.modal}>
				<Title size="m">Diferencias encontradas</Title>
				<Text style={S.muted}>
					Estos sitios no coinciden con su respaldo. Elige qué hacer con cada uno; nada se hace
					hasta que pulses "Aplicar".
				</Text>
				<table style={{ ...S.table, marginTop: 10 }}>
					<thead>
						<tr>
							<th style={S.th}>Sitio</th>
							<th style={S.th}>Situación</th>
							<th style={S.th}>¿Qué hacer?</th>
						</tr>
					</thead>
					<tbody>
						{diffs.map((r) => (
							<tr key={r.key}>
								<td style={S.td}>
									<b>{r.name}</b>
									{r.actual && (
										<div style={S.muted}>
											Respaldo: {fmtDate(r.actual.createdAt)} ({r.actual.host})
										</div>
									)}
								</td>
								<td style={S.td}>
									<Pill color={STATUS[r.status].color}>{STATUS[r.status].label}</Pill>
									{r.note && <div style={{ ...S.muted, marginTop: 3 }}>{r.note}</div>}
								</td>
								<td style={S.td}>
									<select
										style={S.input}
										value={choice[r.key] ?? 'skip'}
										onChange={(e) =>
											setChoice((c) => ({ ...c, [r.key]: e.target.value as Decision }))
										}
									>
										{optionsFor(r).map((d) => (
											<option key={d} value={d}>
												{DECISIONS[d]}
												{d === r.suggested && d !== 'skip' ? ' (sugerido)' : ''}
											</option>
										))}
									</select>
								</td>
							</tr>
						))}
					</tbody>
				</table>
				<div style={{ ...S.row, marginTop: 16, justifyContent: 'flex-end' }}>
					<Button onClick={() => act(() => api.dismissReview())}>Ahora no</Button>
					<PrimaryButton
						onClick={() =>
							act(() =>
								api.apply(diffs.map((r) => ({ key: r.key, decision: choice[r.key] ?? 'skip' }))),
							)
						}
					>
						Aplicar ({todo})
					</PrimaryButton>
				</div>
			</div>
		</div>
	);
}

/* ---------------------------------------------------------------- limpieza */

function CleanupSection({ items, busy, act }: { items: CleanupItem[]; busy: boolean; act: Act }) {
	const [open, setOpen] = useState(false);
	const known = items.filter((i) => i.bytes != null);
	const total = known.reduce((s, i) => s + (i.bytes ?? 0), 0);
	const sizeText = known.length < items.length ? 'calculando tamaño…' : fmtBytes(total);

	const run = (paths: string[]) =>
		act(async () => {
			if (
				!window.confirm(
					`Se borrarán ${paths.length} copia(s) temporal(es). Hazlo solo si ya abriste tus sitios y funcionan bien. ¿Continuar?`,
				)
			)
				return;
			const failed = await api.cleanup(paths, false);
			if (
				failed.length &&
				window.confirm(
					`${failed.length} carpeta(s) no se pueden mandar a la papelera (los discos externos no tienen papelera).\n\n¿Borrarlas definitivamente?`,
				)
			) {
				await api.cleanup(failed, true);
			}
		});

	return (
		<div style={S.section}>
			<div style={S.between}>
				<div style={{ maxWidth: 560 }}>
					<Title size="m">Limpieza (opcional)</Title>
					<Text style={S.muted}>
						{items.length} copia(s) que el addon guardó por seguridad ({sizeText}). Ya no se usan.
						Cuando compruebes que tus sitios abren bien, bórralas para liberar espacio. Si no,
						puedes dejarlas.
					</Text>
				</div>
				<div style={S.row}>
					<Button style={S.small} disabled={busy} onClick={() => run(items.map((i) => i.path))}>
						Borrar todo
					</Button>
					<button type="button" style={S.link} onClick={() => setOpen((o) => !o)}>
						{open ? 'Ocultar detalle ▴' : 'Ver detalle ▾'}
					</button>
				</div>
			</div>
			{open && (
				<table style={{ ...S.table, marginTop: 10 }}>
					<tbody>
						{items.map((i) => (
							<tr key={i.path}>
								<td style={S.td} title={i.path}>
									{i.label}
									<div style={S.muted}>{i.path}</div>
								</td>
								<td style={{ ...S.td, whiteSpace: 'nowrap', ...S.muted }}>{fmtBytes(i.bytes)}</td>
								<td style={{ ...S.td, textAlign: 'right' }}>
									<MoreMenu
										items={[
											{ label: 'Abrir', onClick: () => act(() => api.openPath(i.path)) },
											{
												label: 'Borrar',
												danger: true,
												disabled: busy,
												onClick: () => run([i.path]),
											},
										]}
									/>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</div>
	);
}

/* ---------------------------------------------------------------- ajustes */

function SettingsSection({ ov, act }: { ov: Overview; act: Act }) {
	const [open, setOpen] = useState(false);
	const [excl, setExcl] = useState(ov.settings.excludes.join('\n'));
	useEffect(() => setExcl(ov.settings.excludes.join('\n')), [ov.settings.excludes]);
	return (
		<div style={S.section}>
			<div style={S.between}>
				<Title size="m">Ajustes</Title>
				<button type="button" style={S.link} onClick={() => setOpen((o) => !o)}>
					{open ? 'Ocultar ▴' : 'Mostrar ▾'}
				</button>
			</div>
			{open && (
				<>
					<div style={{ ...S.row, marginTop: 10 }}>
						<Switch
							checked={ov.settings.autoCompare}
							onChange={(_n: string, v: boolean) => act(() => api.setSettings({ autoCompare: v }))}
						/>
						<Text>Comparar al conectar el disco y preguntar si hay diferencias</Text>
					</div>
					<div style={{ ...S.row, marginTop: 12 }}>
						<Text>
							Carpeta de sitios de este PC: <code>{ov.settings.sitesRoot}</code>
						</Text>
						<button
							type="button"
							style={S.link}
							onClick={() =>
								act(async () => {
									const d = await api.chooseFolder(
										'Carpeta donde viven los sitios de Local en este PC',
									);
									if (d) await api.setSettings({ sitesRoot: d });
								})
							}
						>
							Cambiar…
						</button>
					</div>
					<div style={{ marginTop: 14 }}>
						<Text>No incluir en los respaldos (uno por línea):</Text>
						<textarea
							style={{
								...S.input,
								width: '100%',
								height: 130,
								fontFamily: 'monospace',
								fontSize: 12,
								marginTop: 6,
							}}
							value={excl}
							onChange={(e) => setExcl(e.target.value)}
						/>
						<div style={{ ...S.row, marginTop: 6 }}>
							<Button
								style={S.small}
								onClick={() =>
									act(() =>
										api.setSettings({
											excludes: excl
												.split('\n')
												.map((l) => l.trim())
												.filter(Boolean),
										}),
									)
								}
							>
								Guardar exclusiones
							</Button>
							<span style={S.muted}>Siempre se excluyen logs/ y los .sql viejos de app/sql.</span>
						</div>
					</div>
				</>
			)}
		</div>
	);
}
