/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExtensionContext } from 'vscode';

import { CommandHandler } from './types';
import { WebShell } from './webShell';

/**
 * The public, cross-extension surface for contributing commands to the Web
 * Shell. Returned by `activate()`; reached by other extensions through
 * `vscode.extensions.getExtension('ms-vscode.webshell')`.
 */
export interface WebShellApi {

	/**
	 * The version of the Webshell API and the extension version, following
	 * semver semantics.
	 */
	readonly versions: { api: number; extension: string };

	/**
	 * Registers a handler for a top-level shell command.
	 *
	 * @param command The command name, as typed at the shell prompt.
	 * @param handler Invoked with the command's arguments whenever a user
	 * runs `command` in a Web Shell terminal.
	 */
	registerCommandHandler(command: string, handler: CommandHandler): void;

	/**
	 * Removes a previously registered command handler.
	 */
	unregisterCommandHandler(command: string): void;
}

export class ApiLoader {

	private readonly context: ExtensionContext;

	constructor(context: ExtensionContext) {
		this.context = context;
	}

	load(): WebShellApi;
	load(apiVersion: 1): WebShellApi;
	load(_apiVersion?: number): WebShellApi {
		const version: string | undefined = this.context.extension.packageJSON?.version;
		if (typeof version !== 'string') {
			throw new Error(`Failed to determine extension version. Found ${version}`);
		}
		return {
			versions: { api: 1, extension: version },
			registerCommandHandler(command: string, handler: CommandHandler): void {
				WebShell.registerCommandHandler(command, handler);
			},
			unregisterCommandHandler(command: string): void {
				WebShell.unregisterCommandHandler(command);
			}
		};
	}
}
