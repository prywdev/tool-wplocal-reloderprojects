// Punto de entrada del proceso main del addon "Sitios Portables".
import * as LocalMain from '@getflywheel/local/main';
import { Controller } from './main/controller';
import { logger } from './main/localApi';

export default function (context: LocalMain.AddonMainContext): void {
	const { electron } = context;
	const userDataPath: string =
		(process as unknown as { electronPaths?: { userDataPath?: string } }).electronPaths
			?.userDataPath ?? electron.app.getPath('userData');

	try {
		Controller.addMenu();
	} catch (e) {
		logger().warn(`No se pudo añadir el menú: ${(e as Error).message}`);
	}

	const controller = new Controller(electron, userDataPath);
	controller
		.init()
		.catch((e) => logger().error(`Sitios Portables no pudo iniciar: ${(e as Error).message}`));
	electron.app.on('before-quit', () => controller.dispose());
}
