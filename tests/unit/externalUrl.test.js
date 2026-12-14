'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { isSafeExternalUrl, schemeOf } = require('../../app/utils/externalUrl');

// A page controls the URL handed to the new-window handler, so only the
// schemes the app is meant to open may reach the operating system (#3240).
describe('externalUrl', () => {
	it('accepts web, mail, phone, SIP and Teams schemes', () => {
		for (const url of [
			'https://teams.cloud.microsoft/l/chat/abc',
			'http://example.com/',
			'mailto:user@example.com',
			'tel:+15551234567',
			'sip:user@example.com',
			'msteams:l/chat/abc',
			'web+msteams://teams.microsoft.com/l/chat/abc',
		]) {
			assert.strictEqual(isSafeExternalUrl(url), true, url);
		}
	});

	it('refuses file links and other apps\' custom schemes', () => {
		for (const url of [
			'file:///etc/passwd',
			'javascript:alert(1)',
			'data:text/html,hello',
			'ms-settings:privacy',
			'slack://channel',
			'not a url',
		]) {
			assert.strictEqual(isSafeExternalUrl(url), false, url);
		}
	});

	it('reports the scheme, or null for an unparseable URL', () => {
		assert.strictEqual(schemeOf('https://example.com'), 'https:');
		assert.strictEqual(schemeOf('not a url'), null);
	});
});
