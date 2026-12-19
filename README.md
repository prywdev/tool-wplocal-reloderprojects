# Respaldos Local en Disco

Addon para [Local](https://localwp.com) (WordPress local de WP Engine) que convierte un **disco externo en
respaldo y actualizador** de tus sitios. Los sitios funcionan en cada PC; el disco guarda una copia de cada
uno, que puedes actualizar, restaurar o llevar a otro PC con un clic.

**Desarrollado por PRYW** · Licencia [GPL-3.0-or-later](LICENSE)

---

## Qué hace

- **Respaldar** un sitio en el disco con un clic, o todos a la vez.
- Guarda **2 versiones por sitio**: la **actual** y la **anterior**.
- Al **conectar el disco**, compara cada sitio con su respaldo y, si no coinciden, pregunta qué hacer
  con cada uno: **Actualizar el sitio con el respaldo** o **Actualizar el respaldo**. Nada se hace sin tu clic.
- **Avisos sin entrar al panel**: un resumen encima de la lista de sitios ("✓ Respaldos al día" o
  "⚠ 2 sitios desactualizados con el respaldo") y un aviso en la página de cada sitio desactualizado.
- **Bajar a este PC**: en un PC que no tiene el sitio, lo crea en Local con archivos y base de datos.
- **Volver a la versión anterior** si un sitio se rompe.
- El disco se reconoce **aunque cambie la letra de la unidad** entre PCs.

## Formato de los respaldos

Cada versión es un `.zip` con **el mismo formato que "Export" de Local** (`app/public`, `app/sql/local.sql`,
`conf`, `local-site.json`): se puede importar en cualquier Local arrastrándolo a la ventana, aunque no tenga
este addon.

Para que pesen lo mínimo:
- el texto (PHP, JS, CSS, SQL) va con compresión máxima;
- imágenes, vídeos, fuentes y otros archivos ya comprimidos se guardan tal cual;
- no se incluyen cachés, logs, carpetas de plugins de copias (ai1wm, updraft…) ni `.sql` viejos.
  La lista se edita en **Ajustes**.

Ejemplo real: un sitio de 161 MB (6 157 archivos) → respaldo de 57 MB.

```
<disco>\<carpeta de respaldos>\
  .local-respaldos.json             ← marcador del disco
  <sitio>\actual.zip    actual.json
  <sitio>\anterior.zip  anterior.json
```

## Cómo detecta los cambios

Por cada sitio calcula una huella de los archivos (ruta, tamaño, fecha) y otra de la base de datos (sin la
fecha del volcado ni datos que cambian solos al visitar el sitio, como transients o cron). Cada PC recuerda
con qué versión del disco quedó igual la última vez. Con el disco conectado, los sitios detenidos se revisan
solos cada 5 minutos; los iniciados, al detenerlos o al pulsar **Comparar**.

| Situación | Estado | Sugerencia |
|---|---|---|
| Igual que el respaldo | Al día | — |
| Cambió en este PC | Cambios en este PC | Actualizar el respaldo |
| No cambió aquí, pero el disco tiene una versión más nueva | Respaldo más nuevo | Actualizar el sitio |
| Cambiaron los dos, o nunca se sincronizó | Diferentes | Tú eliges |
| Solo está en el disco | Solo en el disco | Bajar a este PC |
| Solo está en este PC | Sin respaldo | Crear respaldo |

## Seguridad

- Un respaldo nuevo se escribe aparte, se verifica y solo entonces reemplaza al actual.
- Al restaurar, la carpeta del sitio no se borra: queda como `<sitio>.antes-restaurar-<fecha>` (con su base
  de datos guardada). Si algo falla, el sitio se deja como estaba.
- Lo que el addon aparta aparece en **Limpieza** y solo se borra cuando tú lo pides.

## Instalación

### Desde el paquete (recomendado)

1. Descarga o genera `local-portable-sites-<versión>.tgz` (`npm run package`).
2. En Local: **Add-ons → Installed → Install from disk** → elige el `.tgz`.
3. Activa **Respaldos Local en Disco** y reinicia Local.

Hay que instalarlo en cada PC donde uses el disco.

### Desde el código

```
npm install
npm run build
npm run link-addon     # enlaza esta carpeta en %APPDATA%\Local\addons
```

Luego actívalo en **Add-ons → Installed** y reinicia Local.

## Primer uso

1. Abre **Respaldos en disco** (recuadro encima de la lista de sitios o menú *File*).
2. **Crear carpeta de respaldos…** en el disco externo.
3. **Respaldar todos**.

En otro PC: instala el addon, elige en **Ajustes** la carpeta donde viven los sitios de ese PC y conecta el
disco. Los sitios aparecen como **Solo en el disco → Bajar a este PC**.

## Desarrollo

```
npm run build      # TypeScript → lib/
npm test           # pruebas (zip, rotación, huellas, comparación, copias, estado)
npm run lint       # Biome
npm run package    # build + .tgz instalable
```

```
src/
  main.ts                 entrada del proceso main
  main/controller.ts      detector del disco, comparación, cola de operaciones, IPC
  main/operations.ts      respaldar, restaurar, bajar, regresar (v1)
  main/archive.ts         ZIP: crear, verificar, extraer, rotar versiones
  main/fingerprint.ts     exclusiones y huellas de archivos / base de datos
  main/compare.ts         estado de cada sitio frente a su respaldo
  main/localApi.ts        envoltura de los servicios internos de Local
  renderer.tsx            entrada del renderer (rutas y hooks)
  renderer/BackupsPanel.tsx, Alerts.tsx, SiteTools.tsx
```

Los registros del addon están en `%APPDATA%\Local\local-lightning.log` (`addon: local-portable-sites`).
Usa servicios internos de Local (verificados con Local 10.2); una versión futura de Local podría cambiarlos.

## Licencia

Copyright © 2026 PRYW

Este programa es software libre: puedes redistribuirlo y/o modificarlo bajo los términos de la
**GNU General Public License** publicada por la Free Software Foundation, versión 3 o (a tu elección)
cualquier versión posterior.

Se distribuye con la esperanza de que sea útil, pero **SIN NINGUNA GARANTÍA**; ni siquiera la garantía
implícita de COMERCIABILIDAD o IDONEIDAD PARA UN PROPÓSITO PARTICULAR. Consulta el archivo [LICENSE](LICENSE)
para más detalles.

*Local es una marca de WP Engine. Este proyecto es independiente y no está afiliado ni respaldado por WP Engine.*
