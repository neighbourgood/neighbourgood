/**
 * This browser's identity on the BitChat mesh.
 *
 * Nodes drop public messages unless a signed announce introduced their sender,
 * and pin the signing key to the peer ID on first sight, so the identity has to
 * survive reloads. It is separate from the account's NG signing key
 * (mesh-keys.ts): this one only proves that packets come from the same radio.
 *
 * The announced "Noise key" is normally a peer's key for private chats. This
 * client doesn't take part in those, so it is 32 random bytes: only the peer ID
 * derived from it is used.
 */

import { peerIdFor } from './bitchat.ts';

const DB_NAME = 'ng-mesh-identity';
const STORE = 'identity';
const KEY = 'self';

export interface MeshIdentity {
	peerID: Uint8Array;
	noiseKey: Uint8Array;
	signingKey: Uint8Array;
	privateKey: CryptoKey;
}

function openDB(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => req.result.createObjectStore(STORE);
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

async function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	const db = await openDB();
	return new Promise((resolve, reject) => {
		const t = db.transaction(STORE, mode);
		const req = fn(t.objectStore(STORE));
		t.oncomplete = () => {
			db.close();
			resolve(req.result);
		};
		t.onerror = () => {
			db.close();
			reject(t.error);
		};
	});
}

export async function createIdentity(): Promise<MeshIdentity> {
	// extractable=false applies to the private key; the public key stays exportable
	const pair = (await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])) as CryptoKeyPair;
	const noiseKey = crypto.getRandomValues(new Uint8Array(32));
	return {
		peerID: await peerIdFor(noiseKey),
		noiseKey,
		signingKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
		privateKey: pair.privateKey
	};
}

let cached: Promise<MeshIdentity> | null = null;

/** Load this browser's identity, creating it on first use. Rejects when Ed25519 is unavailable. */
export function getIdentity(): Promise<MeshIdentity> {
	cached ??= (async () => {
		const stored = await tx<MeshIdentity | undefined>('readonly', (s) => s.get(KEY)).catch(() => undefined);
		if (stored) return stored;
		const identity = await createIdentity();
		// Without storage the identity lasts until the page closes
		await tx('readwrite', (s) => s.put(identity, KEY)).catch(() => {});
		return identity;
	})().catch((e) => {
		cached = null;
		throw e;
	});
	return cached;
}

/** Forget the identity (on logout): the next user of this browser is a different peer. */
export async function clearIdentity(): Promise<void> {
	cached = null;
	await tx('readwrite', (s) => s.clear());
}
