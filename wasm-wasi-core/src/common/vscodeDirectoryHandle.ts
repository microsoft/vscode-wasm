/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { FileType, Uri, workspace } from 'vscode';

import type { AsyncDirectoryEntry, AsyncDirectoryHandle } from './preview3Types';

/**
 * An `AsyncDirectoryHandle` backed by `vscode.workspace.fs`, so Preview 3
 * components can preopen a workspace folder through
 * `AsyncDirectoryFilesystemAdapter`.
 *
 * VS Code's filesystem providers don't expose symlinks in a way this can
 * create or follow, so symlinks in a loaded tree are dropped rather than
 * persisted (`AsyncDirectoryFilesystemAdapter` already does this for any
 * host that can't represent them).
 */
class VscodeDirectoryHandle implements AsyncDirectoryHandle {

	private readonly uri: Uri;

	constructor(uri: Uri) {
		this.uri = uri;
	}

	async list(): Promise<AsyncDirectoryEntry[]> {
		const entries = await workspace.fs.readDirectory(this.uri);
		return entries
			.filter(([, type]) => (type & (FileType.File | FileType.Directory)) !== 0)
			.map(([name, type]) => ({ name, isDirectory: (type & FileType.Directory) !== 0 }));
	}

	getDirectory(name: string): VscodeDirectoryHandle {
		return new VscodeDirectoryHandle(Uri.joinPath(this.uri, name));
	}

	async readFile(name: string): Promise<Uint8Array> {
		return workspace.fs.readFile(Uri.joinPath(this.uri, name));
	}

	async writeFile(name: string, content: Uint8Array): Promise<void> {
		await workspace.fs.writeFile(Uri.joinPath(this.uri, name), content);
	}

	async getOrCreateDirectory(name: string): Promise<VscodeDirectoryHandle> {
		const uri = Uri.joinPath(this.uri, name);
		// Idempotent: does nothing if the directory already exists.
		await workspace.fs.createDirectory(uri);
		return new VscodeDirectoryHandle(uri);
	}

	async remove(name: string, options: { recursive: boolean }): Promise<void> {
		await workspace.fs.delete(Uri.joinPath(this.uri, name), { recursive: options.recursive, useTrash: false });
	}
}

export function createVSCodeDirectoryHandle(uri: Uri): AsyncDirectoryHandle {
	return new VscodeDirectoryHandle(uri);
}
