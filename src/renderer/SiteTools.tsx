import { Button, Text, Title } from '@getflywheel/local-components';
import React, { useCallback, useEffect, useState } from 'react';
import type { SiteRow } from '../shared/types';
import { api, errMsg, fmtBytes, fmtDate, goToPanel, onChanged } from './api';

interface Props {
	site: { id: string; name: string };
}

/** Pestaña "Respaldo" dentro de Herramientas de cada sitio. */
export default function SiteTools({ site }: Props): React.ReactElement {
	const [row, setRow] = useState<SiteRow | null>(null);
	const [hasRoot, setHasRoot] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [msg, setMsg] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		const ov = await api.overview();
		setRow(ov.rows.find((r) => r.siteId === site.id && r.localPath) ?? null);
		setHasRoot(!!ov.backupRoot);
		setBusy(ov.busy);
	}, [site.id]);

	useEffect(() => {
		void refresh();
		return onChanged(() => void refresh());
	}, [refresh]);

	const act = async (fn: () => Promise<unknown>, ok: string) => {
		setMsg(null);
		try {
			await fn();
			setMsg(ok);
		} catch (e) {
			setMsg(`Error: ${errMsg(e)}`);
		} finally {
			void refresh();
		}
	};

	const restore = (v: 'actual' | 'anterior') => {
		const info = v === 'actual' ? row?.actual : row?.anterior;
		if (!info) return;
		if (
			window.confirm(
				`"${site.name}" se reemplazará por la versión ${v} del disco (${fmtDate(info.createdAt)}, ${info.host}). Cómo está ahora se guarda en una carpeta "antes-restaurar". ¿Continuar?`,
			)
		)
			void act(() => api.restore(site.id, v), 'Sitio restaurado.');
	};

	if (!row) return <div style={{ padding: 20 }}>Cargando…</div>;

	return (
		<div style={{ flex: '1', overflowY: 'auto', padding: 20 }}>
			<Title size="m">Respaldo en disco</Title>
			{!hasRoot && (
				<Text>Conecta el disco de respaldos para respaldar o restaurar este sitio.</Text>
			)}
			{hasRoot && !row.actual && <Text>Este sitio todavía no tiene respaldo en el disco.</Text>}
			{row.actual && (
				<Text>
					Versión actual: {fmtDate(row.actual.createdAt)} ({row.actual.host},{' '}
					{fmtBytes(row.actual.zipBytes)})
				</Text>
			)}
			{row.anterior && (
				<Text>
					Versión anterior: {fmtDate(row.anterior.createdAt)} ({row.anterior.host},{' '}
					{fmtBytes(row.anterior.zipBytes)})
				</Text>
			)}
			{row.livesOnDisk && (
				<Text style={{ marginTop: 8 }}>
					Este sitio todavía vive en el disco externo. Regrésalo a este PC desde el panel antes de
					restaurarlo.
				</Text>
			)}
			<div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 14 }}>
				<Button
					disabled={!!busy || !hasRoot}
					onClick={() => act(() => api.backup([site.id]), 'Respaldo guardado en el disco.')}
				>
					Respaldar ahora
				</Button>
				{row.actual && !row.livesOnDisk && (
					<Button disabled={!!busy} onClick={() => restore('actual')}>
						Actualizar desde el disco
					</Button>
				)}
				{row.anterior && !row.livesOnDisk && (
					<Button disabled={!!busy} onClick={() => restore('anterior')}>
						Volver a la versión anterior
					</Button>
				)}
				<Button
					disabled={!!busy}
					onClick={() =>
						act(
							() => api.repairUrls(site.id),
							'Dirección reparada: WordPress ya usa la dirección de este PC.',
						)
					}
				>
					Reparar dirección (URL)
				</Button>
				<Button onClick={goToPanel}>Abrir panel de respaldos</Button>
			</div>
			{busy && <Text style={{ marginTop: 10 }}>En curso: {busy}</Text>}
			{msg && <Text style={{ marginTop: 10 }}>{msg}</Text>}
		</div>
	);
}
