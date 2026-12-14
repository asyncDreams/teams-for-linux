'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const MutterIdleTime = require('../../app/idle/mutterIdleTime');

function fakeBus(invoke) {
	const bus = {
		connection: new EventEmitter(),
		invoke,
	};
	return bus;
}

describe('MutterIdleTime', () => {
	it('returns the idle time in whole seconds', async () => {
		const calls = [];
		const mutter = new MutterIdleTime({
			platform: 'linux',
			getBus: () => fakeBus((message, callback) => {
				calls.push(message);
				callback(null, 5500);
			}),
		});

		assert.strictEqual(await mutter.getIdleSeconds(), 5);
		assert.deepStrictEqual(calls[0], {
			destination: 'org.gnome.Mutter.IdleMonitor',
			path: '/org/gnome/Mutter/IdleMonitor/Core',
			interface: 'org.gnome.Mutter.IdleMonitor',
			member: 'GetIdletime',
		});
	});

	it('stops asking after the first failure', async () => {
		let invokes = 0;
		const mutter = new MutterIdleTime({
			platform: 'linux',
			getBus: () => fakeBus((_message, callback) => {
				invokes += 1;
				callback(new Error('no such service'));
			}),
		});

		const originalDebug = console.debug;
		console.debug = () => {};
		try {
			assert.strictEqual(await mutter.getIdleSeconds(), null);
			assert.strictEqual(await mutter.getIdleSeconds(), null);
		} finally {
			console.debug = originalDebug;
		}
		assert.strictEqual(invokes, 1, 'a failed source is not asked again');
	});

	it('does nothing off Linux', async () => {
		let busAsked = false;
		const mutter = new MutterIdleTime({
			platform: 'darwin',
			getBus: () => {
				busAsked = true;
				return fakeBus(() => {});
			},
		});

		assert.strictEqual(await mutter.getIdleSeconds(), null);
		assert.strictEqual(busAsked, false);
	});

	it('gives up when Mutter does not reply', async () => {
		const originalDebug = console.debug;
		console.debug = () => {};
		try {
			const mutter = new MutterIdleTime({
				platform: 'linux',
				replyTimeoutMs: 10,
				getBus: () => fakeBus(() => {}),
			});
			assert.strictEqual(await mutter.getIdleSeconds(), null);
		} finally {
			console.debug = originalDebug;
		}
	});
});
