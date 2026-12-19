import path from 'node:path';
import { fsp } from './fsutil';

/**
 * Deja la conexión a la BD de wp-config.php como la usa Local en cualquier PC (lo mismo que hace el
 * importador de Local). Algunos sitios traen DB_HOST con el puerto de MySQL del PC donde se crearon
 * (p. ej. '127.0.0.1:10023'), que en otro PC no existe: "Error establishing a database connection".
 * Devuelve true si cambió algo.
 */
export async function fixWpConfig(siteDir: string): Promise<boolean> {
	const candidates = [
		path.join(siteDir, 'app', 'public', 'wp-config.php'),
		path.join(siteDir, 'app', 'wp-config.php'),
	];
	for (const file of candidates) {
		let text: string;
		try {
			text = await fsp.readFile(file, 'utf8');
		} catch {
			continue;
		}
		const want: Record<string, string> = {
			DB_NAME: 'local',
			DB_USER: 'root',
			DB_PASSWORD: 'root',
			DB_HOST: 'localhost',
		};
		let out = text;
		for (const [k, v] of Object.entries(want)) {
			const re = new RegExp(`(['"]${k}['"]\\s*,\\s*)(['"])[^'"]*\\2`, 'g');
			out = out.replace(re, `$1'${v}'`);
		}
		if (out === text) return false;
		await fsp.writeFile(file, out, 'utf8');
		return true;
	}
	return false;
}
