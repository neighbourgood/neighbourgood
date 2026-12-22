// Logout drops the service worker's API cache. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { API_CACHE_NAME, clearApiCache } from '../src/lib/api-cache.ts';

test('deletes the API cache', async () => {
	const deleted = [];
	await clearApiCache({ delete: async (n) => (deleted.push(n), true) });
	assert.deepEqual(deleted, [API_CACHE_NAME]);
});

test('does nothing without the Cache API', async () => {
	await clearApiCache(undefined);
});

test('swallows cache errors', async () => {
	await clearApiCache({ delete: async () => { throw new Error('blocked'); } });
});

test('cache name matches the service worker', async () => {
	const { readFileSync } = await import('node:fs');
	const sw = readFileSync(new URL('../src/service-worker/index.ts', import.meta.url), 'utf8');
	assert.match(sw, new RegExp(`API_CACHE = '${API_CACHE_NAME}'`));
});
