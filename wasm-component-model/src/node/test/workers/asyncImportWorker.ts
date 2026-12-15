/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import RIL from '../../ril';
import { Connection } from '../../../common/api.js';
import { asyncImportWorld } from './asyncImportWorld';

RIL.install();

async function main(): Promise<void> {
	const connection = await Connection.createWorker(asyncImportWorld);
	connection.listen();
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
