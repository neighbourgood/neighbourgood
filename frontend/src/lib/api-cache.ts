/**
 * Name of the service worker's cache of API responses (keyed by URL only, so
 * it holds whatever the last signed-in user fetched). Must match
 * `API_CACHE` in service-worker.ts.
 */
export const API_CACHE_NAME = 'ng-api-v1';

/** Minimal slice of CacheStorage, so the logic can run without a browser. */
export interface CacheStorageLike {
	delete(name: string): Promise<boolean>;
}

/** Delete the cached API responses. Safe where the Cache API is missing (SSR, plain http). */
export async function clearApiCache(storage: CacheStorageLike | undefined = globalThis.caches): Promise<void> {
	if (!storage) return;
	try {
		await storage.delete(API_CACHE_NAME);
	} catch {
		// Cache API unavailable or blocked
	}
}
