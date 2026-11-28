import type { AsyncDirectoryEntry, AsyncDirectoryHandle } from '../../asyncDirectoryFilesystem.js';

// A minimal in-memory stand-in for a real async directory host (OPFS, VS
// Code's workspace fs, ...), for testing AsyncDirectoryFilesystemAdapter
// without a browser or VS Code.
export class FakeDirectory implements AsyncDirectoryHandle {
	private readonly files = new Map<string, Uint8Array>();
	private readonly directories = new Map<string, FakeDirectory>();

	async list(): Promise<AsyncDirectoryEntry[]> {
		return [
			...[...this.files.keys()].map(name => ({ name, isDirectory: false })),
			...[...this.directories.keys()].map(name => ({ name, isDirectory: true }))
		];
	}

	getDirectory(name: string): FakeDirectory {
		const directory = this.directories.get(name);
		if (directory === undefined) {
			throw new Error(`No such directory: ${name}`);
		}
		return directory;
	}

	async readFile(name: string): Promise<Uint8Array> {
		const file = this.files.get(name);
		if (file === undefined) {
			throw new Error(`No such file: ${name}`);
		}
		return file;
	}

	async writeFile(name: string, content: Uint8Array): Promise<void> {
		this.files.set(name, content);
	}

	async getOrCreateDirectory(name: string): Promise<FakeDirectory> {
		let directory = this.directories.get(name);
		if (directory === undefined) {
			directory = new FakeDirectory();
			this.directories.set(name, directory);
		}
		return directory;
	}

	async remove(name: string, _options: { recursive: boolean }): Promise<void> {
		this.files.delete(name);
		this.directories.delete(name);
	}
}
