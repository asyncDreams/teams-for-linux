'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { isSafeExternalUrl, schemeOf } = require('../../app/utils/externalUrl');

// A page controls the URL handed to the new-window handler, so only the
// schemes the app is meant to open may reach the operating system (#3240).
describe('isSafeExternalUrl', () => {
	it('accepts web, mail, phone, SIP and Teams schemes', () => {
		for (const url of [
			'https://teams.cloud.microsoft/l/chat/abc',
			'https://example.com/a?b=1',
			'http://example.com/',
			'HTTPS://EXAMPLE.COM/',
			'mailto:user@example.com',
			'tel:+15551234567',
			'sip:user@example.com',
			'msteams:l/chat/abc',
			'msteams:/l/meetup-join/x',
			'web+msteams://teams.microsoft.com/l/chat/abc',
			'web+msteams:/l/meetup-join/x',
		]) {
			assert.strictEqual(isSafeExternalUrl(url), true, url);
		}
	});

	it('refuses file shares, file links and other handlers', () => {
		for (const url of [
			'file:///etc/passwd',
			'smb://host/share/x.exe',
			'ftp://host/x',
			'ssh://user@host',
			'search-ms:query=x',
			'ms-excel:ofe|u|https://example.com/x.xlsx',
			'vscode://vscode.git/clone?url=https://example.com',
			'ms-settings:privacy',
			'slack://channel',
			'foo-custom://payload',
			'javascript:alert(1)',
			'data:text/html,<b>x</b>',
			'about:blank#x',
			'not a url',
			'',
			undefined,
			null,
		]) {
			assert.strictEqual(isSafeExternalUrl(url), false, String(url));
		}
	});
});

describe('schemeOf', () => {
	it('returns the scheme with its colon, or null when the URL does not parse', () => {
		assert.strictEqual(schemeOf('https://example.com/'), 'https:');
		assert.strictEqual(schemeOf('smb://host/x'), 'smb:');
		assert.strictEqual(schemeOf('not a url'), null);
		assert.strictEqual(schemeOf(undefined), null);
	});
});
