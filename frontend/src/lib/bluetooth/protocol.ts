/**
 * NeighbourGood messages carried inside BitChat public chat messages.
 *
 * BitChat nodes only relay packet types they know, so NG data travels as chat
 * text: a readable summary for neighbours who only have the BitChat app, then
 * the message itself on the last line:
 *
 *   [NeighbourGood] Emergency request (Critical): Need drinking water
 *   ng1:<base64url(deflate-raw(JSON array))>
 *
 * The array is [type, community_id, sender_name, ts, id, data] followed by
 * [author_user_id, key_id, sig] on signed messages (see signing.ts). Long
 * messages are split in two: the summary, then the data line on its own.
 *
 * The packet format itself is in bitchat.ts.
 */

import { deflate, inflate, MAX_PAYLOAD_BYTES } from './bitchat.ts';
import { b64urlDecode, b64urlEncode, canonicalJson } from './signing.ts';

export type NGMeshMessageType =
	| 'emergency_ticket'
	| 'ticket_comment'
	| 'crisis_vote'
	| 'crisis_status'
	| 'direct_message'
	| 'resource_request'
	| 'resource_offer'
	| 'location_checkin';

export interface NGMeshMessage {
	ng: 1;
	type: NGMeshMessageType;
	community_id: number;
	sender_name: string;
	ts: number;
	id: string;
	data: Record<string, unknown>;
	/** Signature fields (see signing.ts); absent on unsigned messages. */
	author_user_id?: number;
	key_id?: string;
	sig?: string;
}

export interface MeshTicketData {
	title: string;
	description: string;
	ticket_type: 'request' | 'offer' | 'emergency_ping';
	urgency: 'low' | 'medium' | 'high' | 'critical';
	/** Same UUID as the REST create of this ticket, so the server never duplicates it. */
	client_id?: string;
}

export interface MeshCommentData {
	ticket_mesh_id: string;
	body: string;
}

export interface MeshVoteData {
	vote_type: 'activate' | 'deactivate';
}

export interface MeshCrisisStatusData {
	new_mode: 'blue' | 'red';
}

export interface MeshDirectMessageData {
	recipient_id: number;
	body: string;
}

export interface MeshResourceData {
	title: string;
	description: string;
	category: string;
	quantity?: number;
}

export interface MeshCheckinData {
	lat: number;
	lng: number;
	status: 'safe' | 'need_help' | 'evacuating';
	note?: string;
}

/** Create a new NG mesh message with auto-generated ID and timestamp. */
export function createNGMessage(
	type: NGMeshMessageType,
	communityId: number,
	senderName: string,
	data: Record<string, unknown>
): NGMeshMessage {
	return {
		ng: 1,
		type,
		community_id: communityId,
		sender_name: senderName,
		ts: Date.now(),
		id: crypto.randomUUID(),
		data
	};
}

/** Only at the very end, so text typed by a user cannot pass for the data line. */
const DATA_LINE = /(?:^|\n)ng1:([A-Za-z0-9_-]+)$/;

/** BitChat on Android hides messages of senders who exceed 1200 characters a minute. */
const MAX_CHAT_LENGTH = 1_000;

/** Chat texts for a message: the readable summary and the data line, in one if short enough. */
export async function encodeNGTexts(msg: NGMeshMessage, summary: string): Promise<string[]> {
	const fields: unknown[] = [msg.type, msg.community_id, msg.sender_name, msg.ts, msg.id, msg.data];
	if (msg.sig) fields.push(msg.author_user_id, msg.key_id, msg.sig);
	const packed = await deflate(new TextEncoder().encode(JSON.stringify(fields)));
	const line = `ng1:${b64urlEncode(packed)}`;
	const text = `${summary}\n${line}`;
	return text.length <= MAX_CHAT_LENGTH ? [text] : [summary, line];
}

/** The NG message in a chat text, or null for ordinary chat and malformed data. */
export async function decodeNGText(text: string): Promise<NGMeshMessage | null> {
	const match = DATA_LINE.exec(text);
	if (!match) return null;
	try {
		const packed = await inflate(b64urlDecode(match[1]), MAX_PAYLOAD_BYTES);
		const fields: unknown = packed && JSON.parse(new TextDecoder().decode(packed));
		if (!Array.isArray(fields)) return null;
		const [type, community_id, sender_name, ts, id, data, author_user_id, key_id, sig] = fields;
		return validateNGMessage({
			ng: 1, type, community_id, sender_name, ts, id, data, author_user_id, key_id, sig
		});
	} catch {
		return null;
	}
}

/**
 * Short ID peers use to confirm a message (see TLV_NG_RECEIVED in bitchat.ts):
 * the first 8 bytes of its UUID in hex, or null when the ID is not a UUID.
 */
export function ackIdFor(messageId: string): string | null {
	const hex = messageId.replace(/-/g, '').toLowerCase();
	return /^[0-9a-f]{32}$/.test(hex) ? hex.slice(0, 16) : null;
}

const NG_MESSAGE_TYPES: ReadonlySet<string> = new Set<NGMeshMessageType>([
	'emergency_ticket',
	'ticket_comment',
	'crisis_vote',
	'crisis_status',
	'direct_message',
	'resource_request',
	'resource_offer',
	'location_checkin'
]);

/** Largest ID the server's database can hold. */
const MAX_DB_ID = 2_147_483_647;
const MAX_FIELDS = 20;
const MAX_FIELD_LENGTH = 5_000;

const TICKET_TYPES: readonly unknown[] = ['request', 'offer', 'emergency_ping'];
const URGENCIES: readonly unknown[] = ['low', 'medium', 'high', 'critical'];

/** Message content is flat: short texts, numbers, booleans. */
function isValidData(type: string, data: unknown): data is Record<string, unknown> {
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
	const values = Object.values(data);
	if (values.length > MAX_FIELDS) return false;
	for (const value of values) {
		if (typeof value === 'string' ? value.length > MAX_FIELD_LENGTH : typeof value === 'object' && value !== null) {
			return false;
		}
	}
	const { title, ticket_type = 'request', urgency = 'medium', lat, lng } = data as Record<string, unknown>;
	if (type === 'location_checkin') return typeof lat === 'number' && typeof lng === 'number';
	if (type !== 'emergency_ticket') return true;
	return typeof title === 'string' && TICKET_TYPES.includes(ticket_type) && URGENCIES.includes(urgency);
}

/**
 * Validate an untrusted decoded JSON value into an NGMeshMessage. Anybody nearby
 * can post one with any BitChat app, so whatever passes here must neither crash
 * the pages that show it nor make the server refuse the whole sync request.
 * Returns null when the value is not a usable NG message.
 */
export function validateNGMessage(obj: unknown): NGMeshMessage | null {
	if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
	const o = obj as Record<string, unknown>;
	if (o.ng !== 1) return null;
	if (typeof o.type !== 'string' || !NG_MESSAGE_TYPES.has(o.type)) return null;
	if (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > 100) return null;
	if (!Number.isInteger(o.community_id) || Number(o.community_id) < 1 || Number(o.community_id) > MAX_DB_ID) return null;
	if (!Number.isSafeInteger(o.ts) || Number(o.ts) < 0) return null;
	const data = o.data ?? {};
	if (!isValidData(o.type, data)) return null;
	const sender_name = typeof o.sender_name === 'string' ? o.sender_name.slice(0, 100) : 'Unknown';
	try {
		// Throws for text and numbers that cannot be sent as JSON
		canonicalJson([o.id, sender_name, data]);
	} catch {
		return null;
	}
	const msg: NGMeshMessage = {
		ng: 1,
		type: o.type as NGMeshMessageType,
		community_id: Number(o.community_id),
		sender_name,
		ts: Number(o.ts),
		id: o.id,
		data
	};
	// Keep signature fields untouched (relays and the server verify them) but
	// only when well-formed; the server treats anything else as unsigned anyway
	if (
		typeof o.author_user_id === 'number' &&
		Number.isSafeInteger(o.author_user_id) &&
		o.author_user_id > 0 &&
		typeof o.key_id === 'string' &&
		o.key_id.length <= 64 &&
		typeof o.sig === 'string' &&
		o.sig.length <= 200
	) {
		msg.author_user_id = o.author_user_id;
		msg.key_id = o.key_id;
		msg.sig = o.sig;
	}
	return msg;
}
