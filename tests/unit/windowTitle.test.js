'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { formatWindowTitle, DEFAULT_APP_TITLE } = require('../../app/utils/windowTitle');

describe('formatWindowTitle', () => {
	it('leaves the page title alone for the default appTitle', () => {
		assert.strictEqual(formatWindowTitle('Chat | Microsoft Teams', DEFAULT_APP_TITLE), 'Chat | Microsoft Teams');
		assert.strictEqual(formatWindowTitle('Chat | Microsoft Teams', ''), 'Chat | Microsoft Teams');
		assert.strictEqual(formatWindowTitle('Chat | Microsoft Teams'), 'Chat | Microsoft Teams');
	});

	it('replaces the trailing Microsoft Teams name', () => {
		assert.strictEqual(formatWindowTitle('Chat | Microsoft Teams', 'Work'), 'Chat | Work');
	});

	it('appends the appTitle when Teams is not in the page title', () => {
		assert.strictEqual(formatWindowTitle('Calendar', 'Work'), 'Calendar - Work');
	});

	it('passes non-string titles through', () => {
		assert.strictEqual(formatWindowTitle(null, 'Work'), null);
		assert.strictEqual(formatWindowTitle(undefined, 'Work'), undefined);
	});
});
