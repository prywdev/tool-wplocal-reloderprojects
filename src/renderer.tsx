// Punto de entrada del renderer del addon "Respaldos Local en Disco".
import type { AddonRendererContext } from '@getflywheel/local/renderer';
import React from 'react';
import { Route } from 'react-router-dom';
import { SidebarAlert, SiteAlert } from './renderer/Alerts';
import BackupsPanel from './renderer/BackupsPanel';
import SiteTools from './renderer/SiteTools';
import { ADDON_ROUTE } from './shared/types';

interface SiteInfoMenuItem {
	menuItem: string;
	path: string;
	render: (props: Record<string, unknown>) => React.ReactElement;
}

export default function (context: AddonRendererContext): void {
	const { hooks } = context;

	// Página principal del addon: /main/local-portable-sites
	hooks.addContent('routes[main]', () => (
		<Route key="local-portable-sites" path={ADDON_ROUTE} render={() => <BackupsPanel />} />
	));

	// Aviso encima de la lista de sitios (resumen; al pulsarlo abre el panel)
	hooks.addContent('SitesSidebar_SiteList:Before', () => <SidebarAlert key="lps-sidebar" />);

	// Aviso en la página de cada sitio cuando no coincide con su respaldo
	hooks.addContent('SiteInfoOverview:Before', (site: { id: string }) =>
		site?.id ? <SiteAlert key={`lps-site-${site.id}`} siteId={site.id} /> : null,
	);

	// Pestaña "Respaldo" en Herramientas de cada sitio
	hooks.addFilter('siteInfoToolsItem', (menu: SiteInfoMenuItem[]) => [
		...menu,
		{
			menuItem: 'Respaldo',
			path: '/local-portable-sites',
			render: (props: Record<string, unknown>) => (
				<SiteTools {...(props as unknown as { site: { id: string; name: string } })} />
			),
		},
	]);
}
