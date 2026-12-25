/**
 * Mesh networking store: the Bluetooth link to a BitChat node, the messages
 * sent and received over it, and their upload to the server.
 *
 * The protocol session itself is in $lib/bluetooth/client.ts.
 */

import { writable, derived, get } from 'svelte/store';
import { t } from 'svelte-i18n';
import {
	isBluetoothSupported,
	openLink,
	requestNode,
	type MeshLink
} from '$lib/bluetooth/connection';
import { MeshClient } from '$lib/bluetooth/client';
import { clearIdentity, getIdentity, type MeshIdentity } from '$lib/bluetooth/identity';
import { chatSummary } from '$lib/bluetooth/chat-text';
import {
	ackIdFor,
	createNGMessage,
	decodeNGText,
	encodeNGTexts,
	validateNGMessage,
	type NGMeshMessage,
	type MeshTicketData,
	type MeshVoteData,
	type MeshResourceData,
	type MeshCheckinData
} from '$lib/bluetooth/protocol';
import { api } from '$lib/api';
import { user } from '$lib/stores/auth';
import type { MeshSyncResult } from '$lib/types';
import { putMessage, deleteMessages, loadMessages, clearMessages } from '$lib/mesh-db';
import {
	saveOfflineTicket,
	addCommentToTicket,
	deleteOfflineTickets,
	clearOfflineTickets,
	type OfflineTicket,
	type OfflineTicketComment
} from '$lib/mesh-triage-db';
import { signMeshMessage } from '$lib/mesh-keys';
import { meshEnabled } from '$lib/stores/mesh-settings';

export type MeshStatus = 'disconnected' | 'scanning' | 'connecting' | 'connected' | 'reconnecting';

// ── Stores ────────────────────────────────────────────────────────────────────

export const meshStatus = writable<MeshStatus>('disconnected');
export const meshDeviceName = writable<string | null>(null);
/** Messages received or sent over the mesh that are not on the server yet. */
export const meshMessages = writable<NGMeshMessage[]>([]);
/** Nicknames of the BitChat users currently around, by peer ID. */
export const meshPeers = writable<Map<string, string>>(new Map());

export const meshIsSupported = derived(meshStatus, () => isBluetoothSupported());
export const meshPeerCount = derived(meshPeers, (peers) => peers.size);

/** Whether messages can be sent now, or will be as soon as the link is back. */
export const meshActive = derived(meshStatus, (status) => status === 'connected' || status === 'reconnecting');

/** Whether the user turned the mesh on and this browser can use it: messages may then be kept for it. */
export const meshAvailable = derived(meshEnabled, (enabled) => enabled && isBluetoothSupported());

/** Our own messages: 'pending' until another NeighbourGood user confirms receiving them. */
export const meshAckStatus = writable<Map<string, 'pending' | 'acked'>>(loadAckStatus());

/** Roughly five minutes: long enough to walk out of range and back. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, ...Array<number>(28).fill(10_000)];

let client: MeshClient | null = null;
let link: MeshLink | null = null;
/** Bumped by every connect and disconnect, so a reconnect loop from before gives up. */
let session = 0;
/** Bumped when the data is wiped (logout): work started for the previous account must not store anything. */
let account = 0;
/** The phone in use, also while connecting, so that disconnecting cancels an attempt. */
let phone: BluetoothDevice | null = null;

// ── Remembered IDs ────────────────────────────────────────────────────────────

const ACK_KEY = 'ng_mesh_delivery';

function loadAckStatus(): Map<string, 'pending' | 'acked'> {
	try {
		return new Map(JSON.parse(localStorage.getItem(ACK_KEY) ?? '[]'));
	} catch {
		return new Map();
	}
}

meshAckStatus.subscribe((statuses) => {
	try {
		if (statuses.size > 0) localStorage.setItem(ACK_KEY, JSON.stringify([...statuses]));
		else localStorage.removeItem(ACK_KEY);
	} catch {
		// Storage unavailable: shown until the page closes
	}
});

/** Nodes replay the last 6 hours, so what we already handled must survive a reload. */
const SEEN_KEY = 'ng_mesh_seen';
/** Own messages that did not reach the mesh yet. */
const UNSENT_KEY = 'ng_mesh_unsent';
const MAX_SEEN = 2_000;

function loadIds(key: string): Set<string> {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
		return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : []);
	} catch {
		return new Set();
	}
}

function saveIds(key: string, ids: Set<string>): void {
	try {
		if (ids.size > 0) localStorage.setItem(key, JSON.stringify([...ids]));
		else localStorage.removeItem(key);
	} catch {
		// Storage unavailable: remembered until the page closes
	}
}

const seenIds = loadIds(SEEN_KEY);
const unsentIds = loadIds(UNSENT_KEY);

function addSeenId(id: string): void {
	seenIds.add(id);
	// Sets iterate in insertion order: the oldest IDs go first
	for (const oldest of seenIds) {
		if (seenIds.size <= MAX_SEEN) break;
		seenIds.delete(oldest);
	}
	saveIds(SEEN_KEY, seenIds);
}

function markSent(id: string): void {
	if (unsentIds.delete(id)) saveIds(UNSENT_KEY, unsentIds);
}

// ── Connection ────────────────────────────────────────────────────────────────

async function loadIdentity(): Promise<MeshIdentity> {
	try {
		return await getIdentity();
	} catch {
		// Ed25519 signatures need Chrome or Edge 137
		throw new Error(get(t)('mesh.browser_outdated'));
	}
}

/** Connect to a nearby BitChat node. Prompts the user with Chrome's device picker. */
export async function connectToMesh(): Promise<void> {
	if (!isBluetoothSupported()) {
		throw new Error(get(t)('mesh.not_supported'));
	}
	disconnectFromMesh();
	const mine = session;

	try {
		meshStatus.set('scanning');
		const identity = await loadIdentity();
		const device = await requestNode();
		if (mine !== session) return;

		phone = device;
		meshStatus.set('connecting');
		await restoreMeshMessages();
		if (mine !== session) return;
		client ??= createClient(identity);
		await connect(device, mine);
	} catch (err) {
		if (mine !== session) return;
		disconnectFromMesh();
		throw err;
	}
}

function createClient(identity: MeshIdentity): MeshClient {
	const created = new MeshClient(identity, () => get(user)?.display_name ?? 'NeighbourGood', {
		onText: handleText,
		onPeers: (peers) => meshPeers.set(peers),
		onDelivered: handleDelivered,
		onSent: markSent
	});
	for (const msg of get(meshMessages)) {
		if (unsentIds.has(msg.id)) transmit(created, msg).catch(() => {});
	}
	return created;
}

async function connect(device: BluetoothDevice, mine: number): Promise<void> {
	const active = client!;
	const handleLost = () => {
		if (mine !== session) return;
		active.detach();
		link = null;
		meshPeers.set(new Map());
		reconnect(device, mine);
	};
	const opened = await openLink(device, { onData: (chunk) => active.receive(chunk), onClose: handleLost });
	if (mine !== session) {
		opened.close();
		return;
	}
	link = opened;
	meshDeviceName.set(opened.name);
	meshStatus.set('connected');
	active.attach(opened.write).catch(() => {
		if (link !== opened) return; // onClose was faster
		opened.close();
		handleLost();
	});
}

async function reconnect(device: BluetoothDevice, mine: number): Promise<void> {
	meshStatus.set('reconnecting');
	for (const delay of RECONNECT_DELAYS_MS) {
		await new Promise((resolve) => setTimeout(resolve, delay));
		if (mine !== session) return;
		try {
			await connect(device, mine);
			return;
		} catch {
			// Still out of range
		}
	}
	if (mine === session) disconnectFromMesh();
}

/** Disconnect from the current BitChat node, or stop trying to reconnect. */
export function disconnectFromMesh(): void {
	session++;
	client?.detach();
	link?.close();
	link = null;
	phone?.gatt?.disconnect();
	phone = null;
	meshStatus.set('disconnected');
	meshDeviceName.set(null);
	meshPeers.set(new Map());
}

// ── Queue and server sync ─────────────────────────────────────────────────────

/**
 * Recover messages persisted to IndexedDB by a previous session, and remember
 * their IDs so the same messages re-delivered over the mesh are not queued twice.
 */
export async function restoreMeshMessages(): Promise<void> {
	const owner = account;
	try {
		const rows = await loadMessages();
		if (owner !== account) return;
		// Re-validate: rows persisted by an older build may be malformed
		const persisted = rows.map((m) => validateNGMessage(m)).filter((m): m is NGMeshMessage => m !== null);
		const valid = new Set(persisted.map((m) => m.id));
		deleteMessages(rows.map((m) => m.id).filter((id) => !valid.has(id))).catch(() => {});
		// IndexedDB returns rows ordered by ID; restore arrival order
		persisted.sort((a, b) => a.ts - b.ts);
		if (persisted.length === 0) return;
		for (const m of persisted) addSeenId(m.id);
		meshMessages.update((msgs) => {
			const existingIds = new Set(msgs.map((m) => m.id));
			const newMsgs = persisted.filter((m) => !existingIds.has(m.id));
			return newMsgs.length > 0 ? [...msgs, ...newMsgs] : msgs;
		});
	} catch {
		// IndexedDB unavailable — continue without recovery
	}
}

/** The list the emergency page shows, in the server's triage order. */
export function ticketListPath(communityId: number): string {
	return `/communities/${communityId}/tickets?limit=100&sort=priority_desc`;
}

/** The server accepts at most this many messages per /mesh/sync request. */
const MESH_SYNC_BATCH_SIZE = 100;

/**
 * Upload queued mesh messages to the server in batches (a single request with
 * more than 100 messages is rejected outright). Only the messages that were
 * actually sent and not reported as failed are removed from the queue —
 * anything received while the request was in flight, and anything the server
 * reported as failed, is kept. Confirmed tickets are also removed from the
 * offline triage view (they are on the server now). Returns null when there
 * was nothing to sync.
 */
export async function syncMeshMessagesToServer(): Promise<MeshSyncResult | null> {
	const sending = get(meshMessages);
	if (sending.length === 0) return null;

	const total: MeshSyncResult = { synced: 0, verified: 0, duplicates: 0, errors: 0, rejected: 0 };
	const failed = new Set<string>();
	let lastBatchEnd = 0;
	try {
		for (let i = 0; i < sending.length; i += MESH_SYNC_BATCH_SIZE) {
			const batch = sending.slice(i, i + MESH_SYNC_BATCH_SIZE);
			const result = await api<MeshSyncResult>('/mesh/sync', {
				method: 'POST',
				body: { messages: batch },
				auth: true
			});
			total.synced += result.synced;
			total.verified = (total.verified ?? 0) + (result.verified ?? 0);
			total.duplicates += result.duplicates;
			total.errors += result.errors;
			total.rejected = (total.rejected ?? 0) + (result.rejected ?? 0);
			if (result.errors > 0) {
				if (result.failed_ids) {
					result.failed_ids.forEach((id) => failed.add(id));
				} else {
					// Older server without per-message results: keep the whole batch
					batch.forEach((m) => failed.add(m.id));
				}
			}
			lastBatchEnd = i + batch.length;
		}
	} finally {
		// Even if a later batch failed (network/HTTP error), drop what was confirmed
		const confirmed = sending.slice(0, lastBatchEnd).filter((m) => !failed.has(m.id));
		if (confirmed.length > 0) {
			removeMeshMessages(confirmed.map((m) => m.id));
			const tickets = confirmed.filter((m) => m.type === 'emergency_ticket').map((m) => m.id);
			deleteOfflineTickets(tickets).catch(() => {});
			// The connection may be gone again in a minute: have the service worker
			// keep the list these tickets are on now
			for (const id of new Set(confirmed.map((m) => m.community_id))) {
				api(ticketListPath(id), { auth: true }).catch(() => {});
			}
		}
	}
	return total;
}

/** Remove specific messages (e.g. after they were synced) from the queue. */
export function removeMeshMessages(ids: string[]): void {
	const drop = new Set(ids);
	meshMessages.set(get(meshMessages).filter((m) => !drop.has(m.id)));
	for (const id of ids) {
		client?.unqueue(id);
		markSent(id);
	}
	meshAckStatus.update((m) => new Map([...m].filter(([id]) => !drop.has(id))));
	deleteMessages(ids).catch(() => {});
	notifyServiceWorker();
}

// ── Sending ───────────────────────────────────────────────────────────────────

async function transmit(via: MeshClient, msg: NGMeshMessage): Promise<void> {
	const texts = await encodeNGTexts(msg, chatSummary(msg, get(t)));
	if (via !== client) throw new Error(get(t)('mesh.not_connected'));
	setAckStatus(msg.id, 'pending');
	via.send(msg.id, texts);
}

/**
 * Send an NG message through the mesh, signed with this browser's key so that
 * whoever syncs it, the server attributes it to its author. It is kept like a
 * received one, so it reaches the server and the offline triage view too.
 * While there is no link it waits for the next one. Returns the message as sent.
 */
export async function sendViaMesh(msg: NGMeshMessage): Promise<NGMeshMessage> {
	const owner = account;
	const outgoing = await signMeshMessage(msg, get(user)?.id);
	if (owner !== account) throw new Error(get(t)('mesh.not_connected'));
	if (client) await transmit(client, outgoing);
	else setAckStatus(outgoing.id, 'pending'); // createClient sends it
	unsentIds.add(outgoing.id);
	saveIds(UNSENT_KEY, unsentIds);
	addSeenId(outgoing.id);
	store(outgoing);
	return outgoing;
}

function setAckStatus(id: string, status: 'pending' | 'acked'): void {
	meshAckStatus.update((m) => new Map(m).set(id, status));
}

/** Broadcast an emergency ticket through the mesh. */
export async function broadcastEmergencyTicket(
	communityId: number,
	senderName: string,
	ticket: MeshTicketData
): Promise<NGMeshMessage> {
	return sendViaMesh(createNGMessage('emergency_ticket', communityId, senderName, { ...ticket }));
}

/** Broadcast a crisis vote through the mesh. */
export async function broadcastCrisisVote(
	communityId: number,
	senderName: string,
	vote: MeshVoteData
): Promise<NGMeshMessage> {
	return sendViaMesh(createNGMessage('crisis_vote', communityId, senderName, { ...vote }));
}

/** Broadcast a resource request through the mesh. */
export async function broadcastResourceRequest(
	communityId: number,
	senderName: string,
	resource: MeshResourceData
): Promise<NGMeshMessage> {
	return sendViaMesh(createNGMessage('resource_request', communityId, senderName, { ...resource }));
}

/** Broadcast a resource offer through the mesh. */
export async function broadcastResourceOffer(
	communityId: number,
	senderName: string,
	resource: MeshResourceData
): Promise<NGMeshMessage> {
	return sendViaMesh(createNGMessage('resource_offer', communityId, senderName, { ...resource }));
}

/** Broadcast a location check-in through the mesh. */
export async function broadcastCheckin(
	communityId: number,
	senderName: string,
	checkin: MeshCheckinData
): Promise<NGMeshMessage> {
	return sendViaMesh(createNGMessage('location_checkin', communityId, senderName, { ...checkin }));
}

/**
 * Forget everything mesh-related on this device (on logout), so the next user
 * of the browser neither sees nor syncs the previous user's mesh data.
 */
export async function clearAllMeshData(): Promise<void> {
	disconnectFromMesh();
	account++;
	client = null;
	meshMessages.set([]);
	meshAckStatus.set(new Map());
	seenIds.clear();
	unsentIds.clear();
	saveIds(SEEN_KEY, seenIds);
	saveIds(UNSENT_KEY, unsentIds);
	await Promise.allSettled([clearMessages(), clearOfflineTickets(), clearIdentity()]);
}

/** Get current mesh messages snapshot. */
export function getMeshMessages(): NGMeshMessage[] {
	return get(meshMessages);
}

// ── Receiving ─────────────────────────────────────────────────────────────────

/** Someone flooding the mesh must not fill up the device. */
const MAX_QUEUED = 1_000;

async function handleText(text: string): Promise<void> {
	const owner = account;
	const msg = await decodeNGText(text);
	if (!msg || owner !== account) return; // ordinary chat, or logged out meanwhile
	const queued = get(meshMessages);
	const isNew = !seenIds.has(msg.id) && !queued.some((m) => m.id === msg.id);
	if (isNew && queued.length >= MAX_QUEUED) return;
	// Confirm repeats too: the sender may have missed the first confirmation
	const ackId = ackIdFor(msg.id);
	if (ackId) client?.acknowledge(ackId);
	if (!isNew) return;
	addSeenId(msg.id);
	store(msg);
}

function handleDelivered(ackIds: string[]): void {
	const confirmed = new Set(ackIds);
	for (const [id, status] of get(meshAckStatus)) {
		if (status === 'pending' && confirmed.has(ackIdFor(id) ?? '')) setAckStatus(id, 'acked');
	}
}

/** Keep a message for the server sync and, for tickets, the offline triage view. */
function store(msg: NGMeshMessage): void {
	meshMessages.update((msgs) => [...msgs, msg]);
	// Persist to IndexedDB (fire-and-forget, one row per message)
	putMessage(msg).catch(() => {});
	notifyServiceWorker();

	const { data } = msg;
	if (msg.type === 'emergency_ticket') {
		const ticket: OfflineTicket = {
			id: msg.id,
			community_id: msg.community_id,
			sender_name: msg.sender_name,
			title: String(data.title || ''),
			description: String(data.description || ''),
			ticket_type: (data.ticket_type as OfflineTicket['ticket_type']) || 'request',
			urgency: (data.urgency as OfflineTicket['urgency']) || 'medium',
			ts: msg.ts,
			comments: []
		};
		saveOfflineTicket(ticket).catch(() => {});
	} else if (msg.type === 'ticket_comment') {
		const comment: OfflineTicketComment = {
			id: msg.id,
			sender_name: msg.sender_name,
			body: String(data.body || ''),
			ts: msg.ts
		};
		const ticketId = data.ticket_mesh_id;
		if (typeof ticketId === 'string' && ticketId) {
			addCommentToTicket(ticketId, comment).catch(() => {});
		}
	}
}

function notifyServiceWorker(): void {
	try {
		navigator.serviceWorker?.controller?.postMessage({ type: 'mesh-queue-updated' });
	} catch {
		// SW not available
	}
}

// Turning the mesh off in Settings also ends a running connection
meshEnabled.subscribe((enabled) => {
	if (!enabled) disconnectFromMesh();
});
