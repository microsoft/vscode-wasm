/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import { PseudoterminalState } from '../api';
import { WasmPseudoterminalImpl } from '../terminal';

function createTerminal(): { pty: WasmPseudoterminalImpl; output: string[] } {
	const pty = new WasmPseudoterminalImpl({ history: true });
	const output: string[] = [];
	pty.onDidWrite(data => output.push(data));
	pty.open();
	return { pty, output };
}

function type(pty: WasmPseudoterminalImpl, text: string): void {
	for (const char of text) {
		pty.handleInput(char);
	}
}

suite('Terminal Tests', () => {
	test('Enter resolves a pending readline with a newline', async () => {
		const { pty } = createTerminal();
		pty.setState(PseudoterminalState.idle);
		const line = pty.readline();
		type(pty, 'ls\r');
		assert.strictEqual(await line, 'ls\n');
	});

	test('Ctrl+D resolves a pending readline with an empty string', async () => {
		const { pty } = createTerminal();
		pty.setState(PseudoterminalState.idle);
		const line = pty.readline();
		pty.handleInput('\x04');
		assert.strictEqual(await line, '');
	});

	test('Ctrl+D resolves a pending readline with partial input', async () => {
		const { pty } = createTerminal();
		pty.setState(PseudoterminalState.idle);
		const line = pty.readline();
		type(pty, 'ab\x04');
		assert.strictEqual(await line, 'ab');
	});

	test('Returning to idle resets end of input', async () => {
		const { pty } = createTerminal();
		pty.handleInput('\x04');
		assert.strictEqual(await pty.readline(), '');
		pty.setState(PseudoterminalState.idle);
		const line = pty.readline();
		type(pty, 'ls\r');
		assert.strictEqual(await line, 'ls\n');
	});

	test('Type-ahead is kept without echo while a command runs', async () => {
		const { pty, output } = createTerminal();
		type(pty, 'ls\r');
		assert.deepStrictEqual(output, []);
		pty.setState(PseudoterminalState.idle);
		await pty.prompt('$ ');
		assert.strictEqual(await pty.readline(), 'ls\n');
		assert.strictEqual(output.join(''), '$ ls\r\n');
	});

	test('Partial type-ahead is shown when a reader waits', async () => {
		const { pty, output } = createTerminal();
		type(pty, 'echo');
		assert.deepStrictEqual(output, []);
		pty.setState(PseudoterminalState.idle);
		await pty.prompt('$ ');
		const line = pty.readline();
		assert.strictEqual(output.join(''), '$ echo');
		type(pty, ' hi\r');
		assert.strictEqual(await line, 'echo hi\n');
	});

	test('Partial type-ahead keeps its cursor position', async () => {
		const { pty, output } = createTerminal();
		type(pty, 'ab');
		pty.handleInput('\x1b[D');
		pty.setState(PseudoterminalState.idle);
		await pty.prompt('$ ');
		const line = pty.readline();
		assert.strictEqual(output.join(''), '$ ab\x1b[D');
		type(pty, 'c\r');
		assert.strictEqual(await line, 'acb\n');
	});
});
