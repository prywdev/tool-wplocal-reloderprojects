// Pruebas de los módulos que no dependen de Local. Ejecutar: npm run build && npm test
// (LPS_LIB permite probar otra carpeta compilada)
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yauzl = require('yauzl');

const lib = process.env.LPS_LIB || path.join(__dirname, '..', 'lib', 'main');
const { copyDir, dirStats, mirrorDir } = require(path.join(lib, 'copy.js'));
const { createJunction, removeJunction, isLink } = require(path.join(lib, 'junction.js'));
const archive = require(path.join(lib, 'archive.js'));
const fp = require(path.join(lib, 'fingerprint.js'));
const { classify } = require(path.join(lib, 'compare.js'));
const { migrateState } = require(path.join(lib, 'state.js'));
const { findMarked, readLegacyLibrary } = require(path.join(lib, 'scanner.js'));
const { isInside, samePath, driveOf } = require(path.join(lib, 'fsutil.js'));

function tmp() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'lps-test-'));
}

function write(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function makeSite(root, folder) {
	const dir = path.join(root, folder);
	write(path.join(dir, 'app', 'public', 'wp-config.php'), '<?php // test\n'.repeat(200));
	write(path.join(dir, 'app', 'public', 'wp-content', 'uploads', 'foto.jpg'), Buffer.alloc(50000, 9));
	write(path.join(dir, 'app', 'public', 'wp-content', 'cache', 'page.html'), 'cache');
	write(path.join(dir, 'app', 'public', 'wp-content', 'debug.log'), 'log');
	write(path.join(dir, 'app', 'sql', 'local.sql'), 'CREATE TABLE t (id int);');
	write(path.join(dir, 'app', 'sql', 'viejo.sql'), 'basura');
	write(path.join(dir, 'conf', 'nginx', 'site.conf.hbs'), 'server {}');
	write(path.join(dir, 'logs', 'php', 'error.log'), 'err');
	return dir;
}

const SQL = (date, transient, post) =>
	[
		'-- MySQL dump 10.13',
		`-- Dump completed on ${date}`,
		'/*!40101 SET NAMES utf8mb4 */;',
		'CREATE TABLE `wp_posts` (id int) ENGINE=InnoDB AUTO_INCREMENT=55 DEFAULT CHARSET=utf8mb4;',
		"INSERT INTO `wp_options` VALUES (1,'siteurl','http://x.local','yes');",
		`INSERT INTO \`wp_options\` VALUES (2,'_transient_feed','${transient}','no');`,
		`INSERT INTO \`wp_options\` VALUES (3,'cron','${transient}','yes');`,
		`INSERT INTO \`wp_posts\` VALUES (1,'${post}');`,
		'',
	].join('\n');

test('exclusiones: fuera cache, logs, *.log y app/sql; dentro conf y wp-config', async () => {
	const dir = makeSite(tmp(), 'sitio');
	const files = await fp.listSiteFiles(dir, fp.makeExcluder(['app/public/wp-content/cache/**', '**/*.log']));
	const rels = files.map((f) => f.rel);
	assert.deepStrictEqual(rels, [
		'app/public/wp-config.php',
		'app/public/wp-content/uploads/foto.jpg',
		'conf/nginx/site.conf.hbs',
	]);
});

test('ZIP: formato de Export de Local, jpg sin recomprimir, verificación y extracción con fechas', async () => {
	const root = tmp();
	const dir = makeSite(root, 'sitio');
	const files = await fp.listSiteFiles(dir, fp.makeExcluder([]));
	const sql = path.join(root, 'dump.sql');
	fs.writeFileSync(sql, SQL('2026-01-01', 'a', 'hola'));
	const info = { format: 1, versionId: 'v1', siteId: 'abc', name: 'Sitio', folder: 'sitio' };
	const zip = path.join(root, 'out', 'nuevo.zip.part');
	const entries = await archive.createSiteArchive({
		dest: zip,
		files,
		sqlFile: sql,
		siteJson: { id: 'abc', name: 'Sitio', domain: 'sitio.local', path: dir },
		info,
	});
	await archive.verifyZip(zip, entries);
	await assert.rejects(archive.verifyZip(zip, entries + 1), /incompleto/);

	const methods = {};
	await new Promise((resolve, reject) =>
		yauzl.open(zip, { lazyEntries: true }, (err, z) => {
			if (err) return reject(err);
			z.on('entry', (e) => {
				methods[e.fileName] = e.compressionMethod;
				z.readEntry();
			});
			z.on('end', resolve);
			z.readEntry();
		}),
	);
	assert.ok('local-site.json' in methods);
	assert.ok('app/sql/local.sql' in methods);
	assert.ok(!('app/sql/viejo.sql' in methods));
	assert.ok(!('logs/php/error.log' in methods));
	assert.strictEqual(methods['app/public/wp-content/uploads/foto.jpg'], 0); // guardado
	assert.strictEqual(methods['app/public/wp-config.php'], 8); // deflate

	const r = await archive.inspectZip(zip);
	assert.strictEqual(r.siteJson.id, 'abc');
	assert.strictEqual(r.info.versionId, 'v1');

	const out = path.join(root, 'extraido');
	await archive.extractZip(zip, out, { skip: ['local-site.json', 'local-backup.json'] });
	assert.ok(!fs.existsSync(path.join(out, 'local-site.json')));
	assert.strictEqual(
		fs.readFileSync(path.join(out, 'app', 'public', 'wp-config.php'), 'utf8'),
		fs.readFileSync(path.join(dir, 'app', 'public', 'wp-config.php'), 'utf8'),
	);
	// misma huella de archivos tras extraer (fechas conservadas)
	const again = await fp.listSiteFiles(out, fp.makeExcluder([]));
	assert.strictEqual(fp.filesFingerprint(again), fp.filesFingerprint(files));
});

test('rotación: la actual pasa a anterior y solo se guardan 2 versiones', async () => {
	const dir = path.join(tmp(), 'sitio');
	fs.mkdirSync(dir, { recursive: true });
	for (const v of ['A', 'B', 'C']) {
		const part = path.join(dir, 'nuevo.zip.part');
		fs.writeFileSync(part, `zip ${v}`);
		await archive.rotate(dir, part, { versionId: v, siteId: 's1' });
	}
	assert.deepStrictEqual(fs.readdirSync(dir).sort(), [
		'actual.json',
		'actual.zip',
		'anterior.json',
		'anterior.zip',
	]);
	assert.strictEqual(fs.readFileSync(path.join(dir, 'actual.zip'), 'utf8'), 'zip C');
	assert.strictEqual(fs.readFileSync(path.join(dir, 'anterior.zip'), 'utf8'), 'zip B');
	assert.strictEqual((await archive.readBackupInfo(dir, 'anterior')).versionId, 'B');
	const list = await archive.listBackupSites(path.dirname(dir));
	assert.strictEqual(list.length, 1);
	assert.strictEqual(list[0].actual.versionId, 'C');
	assert.strictEqual(await archive.backupDirFor(path.dirname(dir), 's1', 'otro'), dir);
});

test('huella de BD: ignora fecha, transients y cron; detecta cambios reales', async () => {
	const root = tmp();
	const a = path.join(root, 'a.sql');
	const b = path.join(root, 'b.sql');
	const c = path.join(root, 'c.sql');
	fs.writeFileSync(a, SQL('2026-01-01', 'x', 'hola'));
	fs.writeFileSync(b, SQL('2026-02-02', 'y', 'hola').replace('AUTO_INCREMENT=55', 'AUTO_INCREMENT=99'));
	fs.writeFileSync(c, SQL('2026-01-01', 'x', 'adiós'));
	assert.strictEqual(await fp.sqlHash(a), await fp.sqlHash(b));
	assert.notStrictEqual(await fp.sqlHash(a), await fp.sqlHash(c));
});

test('comparación: estados y sugerencias', () => {
	const actual = { versionId: 'v2', filesFp: 'F2', dbHash: 'D2', createdAt: new Date().toISOString(), host: 'PC2' };
	assert.strictEqual(classify({ filesFp: 'x', dbHash: 'y' }, null, undefined).status, 'no-backup');
	assert.strictEqual(classify({ filesFp: 'F2', dbHash: 'D2' }, actual, undefined).status, 'same');
	assert.strictEqual(classify({ filesFp: 'F1', dbHash: 'D1' }, actual, undefined).status, 'differs');
	// este PC respaldó v2 y luego cambió
	let r = classify({ filesFp: 'L2', dbHash: 'D1' }, actual, { versionId: 'v2', filesFp: 'L1', dbHash: 'D1' });
	assert.deepStrictEqual([r.status, r.suggested], ['local-changed', 'backup']);
	// este PC no cambió, el disco tiene una versión más nueva de otro PC
	r = classify({ filesFp: 'L1', dbHash: 'D1' }, actual, { versionId: 'v1', filesFp: 'L1', dbHash: 'D1' });
	assert.deepStrictEqual([r.status, r.suggested], ['backup-newer', 'restore']);
	// ambos cambiaron
	r = classify({ filesFp: 'L9', dbHash: 'D1' }, actual, { versionId: 'v1', filesFp: 'L1', dbHash: 'D1' });
	assert.deepStrictEqual([r.status, r.suggested], ['differs', 'skip']);
	// misma versión y sin cambios locales (huella local distinta a la del respaldo por fechas)
	r = classify({ filesFp: 'L1', dbHash: 'D1' }, actual, { versionId: 'v2', filesFp: 'L1', dbHash: 'D1' });
	assert.strictEqual(r.status, 'same');
});

test('mirrorDir: copia lo cambiado, borra lo que sobra y respeta lo excluido', async () => {
	const root = tmp();
	const src = makeSite(root, 'src');
	const dest = path.join(root, 'dest');
	await copyDir(src, dest);
	write(path.join(src, 'app', 'public', 'nuevo.php'), 'nuevo');
	write(path.join(src, 'app', 'public', 'wp-config.php'), 'cambiado');
	fs.rmSync(path.join(src, 'conf', 'nginx', 'site.conf.hbs'));
	write(path.join(dest, 'sobra', 'x.txt'), 'x');
	write(path.join(dest, 'app', 'database', 'ibdata1'), 'no tocar');
	const excl = (rel) => rel.replace(/\\/g, '/').startsWith('app/database');
	const r = await mirrorDir(src, dest, undefined, excl);
	assert.strictEqual(r.copied, 2);
	assert.ok(r.removed >= 2);
	assert.ok(!fs.existsSync(path.join(dest, 'sobra')));
	assert.ok(!fs.existsSync(path.join(dest, 'conf', 'nginx', 'site.conf.hbs')));
	assert.strictEqual(fs.readFileSync(path.join(dest, 'app', 'public', 'wp-config.php'), 'utf8'), 'cambiado');
	assert.strictEqual(fs.readFileSync(path.join(dest, 'app', 'database', 'ibdata1'), 'utf8'), 'no tocar');
	assert.deepStrictEqual(await dirStats(dest, excl), await dirStats(src, excl));
});

test('copyDir copia, verifica y se niega a sobrescribir', async () => {
	const root = tmp();
	const src = makeSite(root, 'a');
	const dest = path.join(root, 'b');
	assert.deepStrictEqual(await copyDir(src, dest), await dirStats(src));
	await assert.rejects(copyDir(src, dest), /ya existe/);
});

test('junction: al quitarlo el destino queda intacto; nunca borra una carpeta real', async () => {
	const root = tmp();
	const target = path.join(root, 'disco', 'database');
	write(path.join(target, 'ibdata1'), 'datos');
	const link = path.join(root, 'run', 'data');
	await createJunction(target, link);
	assert.ok(await isLink(link));
	await removeJunction(link);
	assert.ok(!fs.existsSync(link));
	assert.strictEqual(fs.readFileSync(path.join(target, 'ibdata1'), 'utf8'), 'datos');
	await assert.rejects(removeJunction(target), /carpeta real/);
});

test('estado v1 → v2: conserva originales, BDs viejas y deduce la carpeta de sitios', () => {
	const { data, sitesRootKnown } = migrateState({
		version: 1,
		libraries: { abc: { root: 'G:\\Wordpress Sites', name: 'TRAVEL+BOX' } },
		sites: { s1: { localDbBackup: 'C:\\run\\s1\\mysql\\data.bak-1' }, s2: {} },
		migratedOriginals: [
			{ siteId: 's1', originalPath: 'H:\\Local Sites WP\\uno', renamedTo: 'H:\\Local Sites WP\\uno.migrado-1' },
		],
	});
	assert.strictEqual(data.version, 2);
	assert.ok(sitesRootKnown);
	assert.ok(samePath(data.settings.sitesRoot, 'H:\\Local Sites WP'));
	assert.strictEqual(data.legacy.migratedOriginals.length, 1);
	assert.deepStrictEqual(data.legacy.dbBackups, { s1: 'C:\\run\\s1\\mysql\\data.bak-1' });
	assert.strictEqual(data.legacy.libraries.abc.root, 'G:\\Wordpress Sites');
	assert.ok(data.settings.excludes.length > 3);
	// un estado v2 se carga tal cual
	assert.strictEqual(migrateState({ ...data }).data.legacy.migratedOriginals.length, 1);
});

test('detección: encuentra el marcador de respaldos y la biblioteca v1 en la raíz o un nivel abajo', async () => {
	const drive = tmp();
	const r = await archive.createBackupRoot(path.join(drive, 'Respaldos Local WP'), 'TRAVEL+BOX');
	write(path.join(drive, 'Wordpress Sites', '.local-portable', 'library.json'), JSON.stringify({ libraryId: 'v1lib', name: 'X' }));
	const roots = await findMarked(archive.readBackupRoot, [drive]);
	assert.deepStrictEqual(roots.map((x) => x.libraryId), [r.libraryId]);
	const legacy = await findMarked(readLegacyLibrary, [drive]);
	assert.deepStrictEqual(legacy.map((x) => x.libraryId), ['v1lib']);
	// crear otra vez no cambia el id
	assert.strictEqual((await archive.createBackupRoot(r.root, 'otro')).libraryId, r.libraryId);
});

test('rutas: isInside / samePath / driveOf', () => {
	assert.ok(isInside('G:\\Wordpress Sites\\a', 'g:/wordpress sites'));
	assert.ok(!isInside('G:\\Wordpress Sites2', 'G:\\Wordpress Sites'));
	assert.ok(samePath('H:/Local Sites WP/', 'h:\\local sites wp'));
	assert.strictEqual(driveOf('g:\\x'), 'G:');
});

test('wp-config: la conexión a la BD queda como la usa Local en cualquier PC', async () => {
	const { fixWpConfig } = require(path.join(lib, 'wpconfig.js'));
	const dir = path.join(tmp(), 'sitio');
	const file = path.join(dir, 'app', 'public', 'wp-config.php');
	write(
		file,
		[
			'<?php',
			"define('DB_NAME', 'local');",
			"define('DB_USER', 'root');",
			"define('DB_PASSWORD', 'root');",
			"define('DB_HOST', '127.0.0.1:10023');",
			"define( 'DB_CHARSET', 'utf8' );",
			"$table_prefix = 'wp_';",
		].join('\n'),
	);
	assert.strictEqual(await fixWpConfig(dir), true);
	const out = fs.readFileSync(file, 'utf8');
	assert.ok(out.includes("define('DB_HOST', 'localhost');"));
	assert.ok(out.includes("define( 'DB_CHARSET', 'utf8' );"));
	assert.ok(out.includes("$table_prefix = 'wp_';"));
	// formato con espacios y ya correcto: no cambia nada
	const ok = path.join(tmp(), 'ok');
	write(path.join(ok, 'app', 'public', 'wp-config.php'), "<?php\ndefine( 'DB_HOST', 'localhost' );\ndefine( 'DB_NAME', 'local' );\n");
	assert.strictEqual(await fixWpConfig(ok), false);
	// sin wp-config: no falla
	assert.strictEqual(await fixWpConfig(path.join(tmp(), 'vacio')), false);
});
