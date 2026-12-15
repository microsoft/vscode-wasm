/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { AsyncFunctionType, FunctionType, u32 } from '../../../common/api.js';

/**
 * World used by the async import end-to-end test. The test and the worker share
 * this definition so that the package qualifier and the function names cannot
 * drift apart.
 */
export const asyncImportWorld = {
	id: 'wanted:async-worker/test',
	witName: 'test',
	imports: {
		functions: new Map<string, FunctionType>([
			['asyncLog', new AsyncFunctionType('async-log', [['msg', u32]], u32)]
		])
	},
	exports: {
		functions: new Map<string, FunctionType>([
			['trigger', new FunctionType('trigger', [['value', u32]], u32)]
		])
	}
};
