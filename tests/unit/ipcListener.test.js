'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { runIpcListener } = require('../../app/utils/ipcListener');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function captureErrors() {
	const messages = [];
	const original = console.error;
	console.error = (message, details) => messages.push([message, details]);
	return {
		messages,
		restore() {
			console.error = original;
		},
	};
}

describe('runIpcListener', () => {
	it('returns the handler result and passes the event and args', () => {
		const event = { sender: 'frame' };
		const result = runIpcListener('demo', (received, a, b) => {
			assert.strictEqual(received, event);
			return a + b;
		}, event, [1, 2]);
		assert.strictEqual(result, 3);
	});

	it('contains a synchronous throw and logs only the channel and message', () => {
		const captured = captureErrors();
		try {
			const result = runIpcListener('demo', () => {
				throw new Error('boom');
			}, {}, []);
			assert.strictEqual(result, undefined);
		} finally {
			captured.restore();
		}
		assert.deepStrictEqual(captured.messages, [
			['[IPC] Handler for demo threw', { message: 'boom' }],
		]);
	});

	it('contains a rejected promise', async () => {
		const captured = captureErrors();
		try {
			runIpcListener('demo', async () => {
				throw new Error('async boom');
			}, {}, []);
			await tick();
		} finally {
			captured.restore();
		}
		assert.deepStrictEqual(captured.messages, [
			['[IPC] Handler for demo rejected', { message: 'async boom' }],
		]);
	});
});
