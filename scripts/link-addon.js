#!/usr/bin/env node
/**
 * Enlaza esta carpeta en la carpeta de add-ons de Local para desarrollo:
 *   %APPDATA%\Local\addons\local-portable-sites  ──junction──▶  <este repo>
 * Después: abre Local → Add-ons → Installed → activa "Sitios Portables" y reinicia Local.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appData =
	process.platform === 'win32'
		? process.env.APPDATA
		: process.platform === 'darwin'
			? path.join(os.homedir(), 'Library', 'Application Support')
			: path.join(os.homedir(), '.config');
const addonsDir = path.join(appData, 'Local', 'addons');
const link = path.join(addonsDir, 'local-portable-sites');
const target = path.resolve(__dirname, '..');

if (!fs.existsSync(path.join(target, 'lib', 'main.js'))) {
	console.error('Primero compila el addon: npm run build');
	process.exit(1);
}
fs.mkdirSync(addonsDir, { recursive: true });

let st = null;
try {
	st = fs.lstatSync(link);
} catch {
	/* no existe */
}
if (st) {
	if (st.isSymbolicLink() && path.resolve(fs.readlinkSync(link)) === target) {
		console.log(`Ya enlazado: ${link} → ${target}`);
		process.exit(0);
	}
	console.error(`Ya existe ${link} y no apunta a este repo. Revísalo y bórralo a mano si corresponde.`);
	process.exit(1);
}
fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
console.log(`Enlazado: ${link} → ${target}`);
console.log('Ahora: Local → Add-ons → Installed → activa "Sitios Portables" y reinicia Local.');
