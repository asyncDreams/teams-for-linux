'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

// A loaded Teams page must survive a network flip or a resume: it keeps working
// from its local cache. Only a real main-frame failure makes the next refresh
// reload it (#2969).
const electronPath = require.resolve('electron');
const managerPath = require.resolve('../../app/connectionManager');

function installElectronMock() {
	require.cache[electronPath] = {
		id: electronPath,
		filename: electronPath,
		loaded: true,
		exports: {
			ipcMain: { on() {}, removeListener() {} },
			powerMonitor: { on() {}, removeListener() {} },
			net: {
				request() {
					throw new Error('not used in this test');
				},
				resolveHost() {
					return Promise.reject(new Error('not used in this test'));
				},
				isOnline() {
					return false;
				},
			},
		},
	};
}

function makeWindow(loadedUrl) {
	const webContents = new EventEmitter();
	webContents.getURL = () => loadedUrl;
	return {
		webContents,
		reloadCalls: 0,
		titles: [],
		isDestroyed: () => false,
		reload() {
			this.reloadCalls += 1;
		},
		async loadURL() {},
		setTitle(title) {
			this.titles.push(title);
		},
	};
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function startManager(window, online) {
	const ConnectionManager = require(managerPath);
	const manager = new ConnectionManager();
	manager.isOnline = async () => online;
	manager.start('https://teams.cloud.microsoft', {
		window,
		config: { url: 'https://teams.cloud.microsoft', chromeUserAgent: 'test' },
	});
	await tick();
	await tick();
	return manager;
}

describe('ConnectionManager health guard', () => {
	beforeEach(() => {
		installElectronMock();
		delete require.cache[managerPath];
	});

	afterEach(() => {
		delete require.cache[electronPath];
		delete require.cache[managerPath];
	});

	it('leaves a loaded page alone when the connectivity check recovers', async () => {
		const window = makeWindow('https://teams.cloud.microsoft/');
		const manager = await startManager(window, true);
		try {
			assert.strictEqual(window.reloadCalls, 0, 'healthy page is not reloaded');
			assert.deepStrictEqual(window.titles, []);
		} finally {
			manager.cleanup();
		}
	});

	it('reloads on an explicit user refresh', async () => {
		const window = makeWindow('https://teams.cloud.microsoft/');
		const manager = await startManager(window, true);
		try {
			await manager.refresh(true);
			assert.strictEqual(window.reloadCalls, 1);
		} finally {
			manager.cleanup();
		}
	});

	it('reloads after a main-frame network failure', async () => {
		const window = makeWindow('https://teams.cloud.microsoft/');
		const manager = await startManager(window, true);
		try {
			window.webContents.emit(
				'did-fail-load',
				{},
				-106,
				'ERR_INTERNET_DISCONNECTED',
				'https://teams.cloud.microsoft/',
				true,
			);
			await manager.refresh();
			assert.strictEqual(window.reloadCalls, 1);
			assert.deepStrictEqual(window.titles, ['Waiting for network...']);
		} finally {
			manager.cleanup();
		}
	});

	it('keeps the page and shows the offline title while the network is down', async () => {
		const window = makeWindow('https://teams.cloud.microsoft/');
		const manager = await startManager(window, false);
		try {
			await manager.refresh(true);
			assert.strictEqual(window.reloadCalls, 0);
			assert.deepStrictEqual(window.titles, [
				'Waiting for network...',
				'No internet connection',
			]);
		} finally {
			manager.cleanup();
		}
	});
});
