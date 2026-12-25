/**
 * BitChat wire format (public mesh traffic only).
 *
 * Implements the parts of the BitChat binary protocol a web client needs to be
 * a normal public participant: signed announces, public chat messages,
 * fragments and history requests. Private (Noise) traffic is not implemented.
 *
 *   v1 frame: version(1) type(1) ttl(1) timestamp(8, ms) flags(1) length(2)
 *             senderID(8) [recipientID(8)] payload(length) [signature(64)]
 *   v2 frame: same with length(4) and an optional route after the recipient
 *
 * All integers are big-endian. Ed25519 signatures cover the frame with ttl 0
 * and without the signature, padded to a block size (see signingBytes).
 *
 * Reference: github.com/permissionlesstech/bitchat (BinaryProtocol.swift). The
 * codec is checked against its docs/wire-format-test-vectors.json in
 * tests/mesh-bitchat.test.mjs. Pure module: only WebCrypto and streams.
 */

export const BITCHAT_SERVICE_UUID = 'f47b5e2d-4a9e-4c5a-9b3f-8e1d2c3a4b5c';
export const BITCHAT_CHARACTERISTIC_UUID = 'a1b2c3d4-e5f6-4a5b-8c9d-0e1f2a3b4c5d';

export const PACKET_ANNOUNCE = 0x01;
export const PACKET_MESSAGE = 0x02;
export const PACKET_FRAGMENT = 0x20;
export const PACKET_REQUEST_SYNC = 0x21;

/** Native nodes treat an announce with this TTL as coming from a direct neighbour. */
export const MAX_TTL = 7;

const FLAG_RECIPIENT = 0x01;
const FLAG_SIGNATURE = 0x02;
const FLAG_COMPRESSED = 0x04;
const FLAG_ROUTE = 0x08;
const FLAG_SYNC_REPLY = 0x10;

const ID_SIZE = 8;
const SIGNATURE_SIZE = 64;
const V1_HEADER = 14;
const V2_HEADER = 16;

/**
 * Largest frame written in one go. Web Bluetooth does not expose the negotiated
 * MTU; every BitChat phone negotiates at least 185, of which ATT takes 3.
 */
export const LINK_LIMIT = 182;

/** Largest decoded payload we care about (public chat text and announces). */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

export interface BitchatPacket {
	version: 1 | 2;
	type: number;
	ttl: number;
	/** Unix milliseconds. */
	timestamp: number;
	senderID: Uint8Array;
	recipientID?: Uint8Array;
	route?: Uint8Array[];
	/** Payload exactly as on the wire: still deflated (size prefix included) when `compressed`. */
	payload: Uint8Array;
	compressed: boolean;
	/** Replayed from a node's history in answer to a REQUEST_SYNC. */
	syncReply: boolean;
	signature?: Uint8Array;
}

/** An uncompressed v1 broadcast packet. */
export function createPacket(
	type: number,
	senderID: Uint8Array,
	payload: Uint8Array,
	options: { ttl?: number; timestamp?: number } = {}
): BitchatPacket {
	return {
		version: 1,
		type,
		ttl: options.ttl ?? MAX_TTL,
		timestamp: options.timestamp ?? Date.now(),
		senderID,
		payload,
		compressed: false,
		syncReply: false
	};
}

function view(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

/** Copy into a fresh ArrayBuffer (WebCrypto typings reject SharedArrayBuffer-backed views). */
function buf(bytes: Uint8Array): ArrayBuffer {
	return bytes.slice().buffer as ArrayBuffer;
}

export function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ── Frames ────────────────────────────────────────────────────────────────────

export function encodePacket(p: BitchatPacket): Uint8Array {
	const headerSize = p.version === 2 ? V2_HEADER : V1_HEADER;
	if (p.version === 1 && p.payload.length > 0xffff) throw new Error('Payload too large for a v1 frame');
	const header = new Uint8Array(headerSize);
	const dv = view(header);
	const route = p.version === 2 && p.route?.length ? p.route : null;
	header[0] = p.version;
	header[1] = p.type;
	header[2] = p.ttl;
	dv.setBigUint64(3, BigInt(p.timestamp));
	header[11] =
		(p.recipientID ? FLAG_RECIPIENT : 0) |
		(p.signature ? FLAG_SIGNATURE : 0) |
		(p.compressed ? FLAG_COMPRESSED : 0) |
		(route ? FLAG_ROUTE : 0) |
		(p.syncReply ? FLAG_SYNC_REPLY : 0);
	if (p.version === 2) dv.setUint32(12, p.payload.length);
	else dv.setUint16(12, p.payload.length);

	const parts = [header, p.senderID];
	if (p.recipientID) parts.push(p.recipientID);
	if (route) parts.push(new Uint8Array([route.length]), ...route);
	parts.push(p.payload);
	if (p.signature) parts.push(p.signature);
	return concat(parts);
}

/** Total length of the frame starting at bytes[0], or why it cannot be told. */
export function frameLength(bytes: Uint8Array): number | 'incomplete' | 'invalid' {
	if (bytes.length === 0) return 'incomplete';
	const version = bytes[0];
	if (version !== 1 && version !== 2) return 'invalid';
	const headerSize = version === 2 ? V2_HEADER : V1_HEADER;
	if (bytes.length < headerSize + ID_SIZE) return 'incomplete';
	const flags = bytes[11];
	const payloadLength = version === 2 ? view(bytes).getUint32(12) : view(bytes).getUint16(12);
	let size = headerSize + ID_SIZE + (flags & FLAG_RECIPIENT ? ID_SIZE : 0);
	if (version === 2 && flags & FLAG_ROUTE) {
		if (bytes.length <= size) return 'incomplete';
		size += 1 + bytes[size] * ID_SIZE;
	}
	return size + payloadLength + (flags & FLAG_SIGNATURE ? SIGNATURE_SIZE : 0);
}

/** Decode one frame (trailing padding is ignored). Returns null when malformed. */
export function decodePacket(bytes: Uint8Array): BitchatPacket | null {
	const total = frameLength(bytes);
	if (typeof total !== 'number' || bytes.length < total) return null;
	const version = bytes[0] as 1 | 2;
	const flags = bytes[11];
	const timestamp = Number(view(bytes).getBigUint64(3));
	if (!Number.isSafeInteger(timestamp)) return null;

	// Copies: the frame may point into a buffer the BLE stack reuses
	let offset = version === 2 ? V2_HEADER : V1_HEADER;
	const take = (n: number) => bytes.slice(offset, (offset += n));
	const senderID = take(ID_SIZE);
	const recipientID = flags & FLAG_RECIPIENT ? take(ID_SIZE) : undefined;
	let route: Uint8Array[] | undefined;
	if (version === 2 && flags & FLAG_ROUTE) {
		const hops = take(1)[0];
		route = Array.from({ length: hops }, () => take(ID_SIZE));
	}
	const signatureSize = flags & FLAG_SIGNATURE ? SIGNATURE_SIZE : 0;
	const payload = take(total - signatureSize - offset);
	return {
		version,
		type: bytes[1],
		ttl: bytes[2],
		timestamp,
		senderID,
		recipientID,
		route,
		payload,
		compressed: (flags & FLAG_COMPRESSED) !== 0,
		syncReply: (flags & FLAG_SYNC_REPLY) !== 0,
		signature: signatureSize ? take(SIGNATURE_SIZE) : undefined
	};
}

export function isBroadcast(p: BitchatPacket): boolean {
	return !p.recipientID || p.recipientID.every((b) => b === 0xff);
}

/** The payload with compression undone; null when it is malformed or too large. */
export async function readPayload(p: BitchatPacket): Promise<Uint8Array | null> {
	if (!p.compressed) return p.payload.length <= MAX_PAYLOAD_BYTES ? p.payload : null;
	const prefix = p.version === 2 ? 4 : 2;
	if (p.payload.length <= prefix) return null;
	const size = p.version === 2 ? view(p.payload).getUint32(0) : view(p.payload).getUint16(0);
	if (size > MAX_PAYLOAD_BYTES) return null;
	const inflated = await inflate(p.payload.subarray(prefix), size);
	return inflated?.length === size ? inflated : null;
}

// ── Compression ───────────────────────────────────────────────────────────────

export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([buf(bytes)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Raw inflate that stops as soon as the output exceeds maxBytes (untrusted input). */
export async function inflate(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array | null> {
	try {
		const stream = new Blob([buf(bytes)])
			.stream()
			.pipeThrough(new DecompressionStream('deflate-raw'));
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return concat(chunks);
			total += value.length;
			if (total > maxBytes) {
				reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} catch {
		return null;
	}
}

// ── Signatures and identity ───────────────────────────────────────────────────

function pad(bytes: Uint8Array, target: number): Uint8Array {
	const missing = target - bytes.length;
	// The padding length has to fit in one byte; frames missing more stay as they are
	if (missing <= 0 || missing > 255) return bytes;
	const out = new Uint8Array(target).fill(missing);
	out.set(bytes);
	return out;
}

/** The bytes a packet's Ed25519 signature covers. */
export function signingBytes(p: BitchatPacket): Uint8Array {
	const unsigned = encodePacket({ ...p, ttl: 0, syncReply: false, signature: undefined });
	const block = [256, 512, 1024, 2048].find((size) => unsigned.length + 16 <= size);
	return pad(unsigned, block ?? unsigned.length);
}

export async function signPacket(p: BitchatPacket, privateKey: CryptoKey): Promise<BitchatPacket> {
	const signature = await crypto.subtle.sign('Ed25519', privateKey, buf(signingBytes(p)));
	return { ...p, signature: new Uint8Array(signature) };
}

export async function verifyPacket(p: BitchatPacket, publicKey: Uint8Array): Promise<boolean> {
	if (!p.signature) return false;
	try {
		const key = await crypto.subtle.importKey('raw', buf(publicKey), 'Ed25519', false, ['verify']);
		return await crypto.subtle.verify('Ed25519', key, buf(p.signature), buf(signingBytes(p)));
	} catch {
		return false;
	}
}

/** Peer IDs are the first 8 bytes of the SHA-256 of the Noise public key. */
export async function peerIdFor(noiseKey: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', buf(noiseKey))).slice(0, ID_SIZE);
}

// ── Announces ─────────────────────────────────────────────────────────────────

const TLV_NICKNAME = 0x01;
const TLV_NOISE_KEY = 0x02;
const TLV_SIGNING_KEY = 0x03;
/**
 * NeighbourGood extension: IDs of messages this device received, 8 bytes each.
 * BitChat apps skip TLVs they don't know, so delivery confirmations travel
 * without a chat message per recipient. Far from the range upstream allocates.
 */
const TLV_NG_RECEIVED = 0xe1;
export const MAX_ACKS_PER_ANNOUNCE = 16;

/** Keeps a plain announce within LINK_LIMIT: a fragmented one doesn't register as a neighbour. */
export const MAX_NICKNAME_BYTES = 26;

export interface Announcement {
	nickname: string;
	noiseKey: Uint8Array;
	signingKey: Uint8Array;
	/** Hex IDs (see ackIdFor) of messages the peer confirms having received. */
	received: string[];
}

/** Cut to at most maxBytes of UTF-8 without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
	let out = '';
	let used = 0;
	for (const char of text) {
		used += new TextEncoder().encode(char).length;
		if (used > maxBytes) break;
		out += char;
	}
	return out;
}

export function encodeAnnouncement(a: Announcement): Uint8Array {
	const tlv = (type: number, value: Uint8Array) =>
		concat([new Uint8Array([type, value.length]), value]);
	const parts = [
		tlv(TLV_NICKNAME, new TextEncoder().encode(truncateUtf8(a.nickname, MAX_NICKNAME_BYTES))),
		tlv(TLV_NOISE_KEY, a.noiseKey),
		tlv(TLV_SIGNING_KEY, a.signingKey)
	];
	if (a.received.length > 0) {
		const ids = a.received.slice(0, MAX_ACKS_PER_ANNOUNCE).map((hex) => {
			return Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
		});
		parts.push(tlv(TLV_NG_RECEIVED, concat(ids)));
	}
	return concat(parts);
}

export function decodeAnnouncement(payload: Uint8Array): Announcement | null {
	let nickname: string | null = null;
	let noiseKey: Uint8Array | null = null;
	let signingKey: Uint8Array | null = null;
	const received: string[] = [];
	for (let i = 0; i + 2 <= payload.length; ) {
		const type = payload[i];
		const value = payload.slice(i + 2, i + 2 + payload[i + 1]);
		if (value.length !== payload[i + 1]) return null;
		i += 2 + value.length;
		if (type === TLV_NICKNAME) nickname = new TextDecoder().decode(value);
		else if (type === TLV_NOISE_KEY) noiseKey = value;
		else if (type === TLV_SIGNING_KEY) signingKey = value;
		else if (type === TLV_NG_RECEIVED) {
			for (let j = 0; j + 8 <= value.length; j += 8) received.push(toHex(value.subarray(j, j + 8)));
		}
	}
	if (nickname === null || noiseKey?.length !== 32 || signingKey?.length !== 32) return null;
	return { nickname, noiseKey, signingKey, received };
}

/**
 * Decode an announce and check that it proves itself: the sender ID must belong
 * to the announced Noise key and the signature to the announced signing key.
 */
export async function verifyAnnounce(p: BitchatPacket): Promise<Announcement | null> {
	const payload = await readPayload(p);
	const announcement = payload && decodeAnnouncement(payload);
	if (!announcement) return null;
	if (toHex(await peerIdFor(announcement.noiseKey)) !== toHex(p.senderID)) return null;
	return (await verifyPacket(p, announcement.signingKey)) ? announcement : null;
}

// ── History ───────────────────────────────────────────────────────────────────

/** Golomb-Rice parameter: about 1 in 2^7 missing packets is skipped per request. */
const FILTER_P = 7;
/** Hardly more than 9 bits each: stays below the 400 bytes native nodes use. */
export const MAX_FILTER_ENTRIES = 350;

export interface KnownPacket {
	hash: bigint;
	timestamp: number;
}

/** What a history request says about a packet we already have. */
export async function knownPacket(p: BitchatPacket, payload: Uint8Array): Promise<KnownPacket> {
	const timestamp = new Uint8Array(8);
	view(timestamp).setBigUint64(0, BigInt(p.timestamp));
	const input = concat([new Uint8Array([p.type]), p.senderID, timestamp, payload]);
	const id = (await crypto.subtle.digest('SHA-256', buf(input))).slice(0, 16);
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', id));
	return { hash: view(digest).getBigUint64(0) & 0x7fffffffffffffffn, timestamp: p.timestamp };
}

/**
 * REQUEST_SYNC payload: a filter of the packets we have. The node answers with
 * the public messages (it keeps them for 6 hours) and announces not in it.
 *
 * The filter is a Golomb-coded set: hashes mapped to [1, M), sorted, their
 * differences written as unary quotient, 0, P-bit remainder. TLVs with 2-byte
 * lengths carry P, M, the bits and, when not all messages fitted, the time from
 * which on the filter is complete. Announces only fill the space left: nodes
 * keep one per peer, so getting some again costs little.
 */
export function encodeHistoryRequest(messages: KnownPacket[], announces: KnownPacket[] = []): Uint8Array {
	const newest = [...messages].sort((a, b) => b.timestamp - a.timestamp);
	const oldest = newest.length > MAX_FILTER_ENTRIES ? newest[MAX_FILTER_ENTRIES - 1] : null;
	const covered = [...newest, ...announces].slice(0, MAX_FILTER_ENTRIES);
	// A missing packet can look like one we have (1 in 2^P). A slightly different
	// range each time makes sure it is a different one next time
	const spread = covered.length * 2 ** (FILTER_P - 3);
	const range = Math.max(1, (covered.length << FILTER_P) + Math.floor(Math.random() * spread));
	const values = new Set(covered.map((k) => Number(k.hash % BigInt(range)) || 1));

	const bits: number[] = [];
	let previous = 0;
	for (const value of [...values].sort((a, b) => a - b)) {
		const x = value - previous - 1;
		previous = value;
		for (let q = x >> FILTER_P; q > 0; q--) bits.push(1);
		bits.push(0);
		for (let i = FILTER_P - 1; i >= 0; i--) bits.push((x >> i) & 1);
	}
	const filter = new Uint8Array(Math.ceil(bits.length / 8));
	bits.forEach((bit, i) => (filter[i >> 3] |= bit << (7 - (i & 7))));

	const tlv = (type: number, value: Uint8Array) =>
		concat([new Uint8Array([type, value.length >> 8, value.length & 0xff]), value]);
	const m = new Uint8Array(4);
	view(m).setUint32(0, range);
	const parts = [tlv(0x01, new Uint8Array([FILTER_P])), tlv(0x02, m), tlv(0x03, filter)];
	if (oldest) {
		const since = new Uint8Array(8);
		view(since).setBigUint64(0, BigInt(oldest.timestamp));
		parts.push(tlv(0x05, since));
	}
	return concat(parts);
}

// ── Fragments ─────────────────────────────────────────────────────────────────

/** fragmentID(8) index(2) total(2) originalType(1) */
const FRAGMENT_HEADER = 13;
/** BitChat on Android refuses larger sets. */
export const MAX_FRAGMENTS = 256;
/** Matches native nodes: they stop relaying fragments of a set after this long. */
export const FRAGMENT_TIMEOUT_MS = 30_000;
export const MAX_PENDING_FRAGMENT_SETS = 32;
export const MAX_BUFFERED_FRAGMENT_BYTES = 512 * 1024;

/** Encode a packet as one frame, or as fragment frames when it exceeds the link limit. */
export function packetToFrames(p: BitchatPacket, linkLimit: number = LINK_LIMIT): Uint8Array[] {
	const frame = encodePacket(p);
	if (frame.length <= linkLimit) return [frame];

	const chunkSize = linkLimit - V1_HEADER - ID_SIZE - FRAGMENT_HEADER;
	const total = Math.ceil(frame.length / chunkSize);
	if (total > MAX_FRAGMENTS) throw new Error('Message too large to send over the mesh');
	const fragmentID = crypto.getRandomValues(new Uint8Array(8));
	return Array.from({ length: total }, (_, index) => {
		const header = new Uint8Array(FRAGMENT_HEADER);
		header.set(fragmentID);
		view(header).setUint16(8, index);
		view(header).setUint16(10, total);
		header[12] = p.type;
		const chunk = frame.subarray(index * chunkSize, (index + 1) * chunkSize);
		return encodePacket(
			createPacket(PACKET_FRAGMENT, p.senderID, concat([header, chunk]), {
				ttl: p.ttl,
				timestamp: p.timestamp
			})
		);
	});
}

interface FragmentSet {
	chunks: (Uint8Array | null)[];
	originalType: number;
	received: number;
	bytes: number;
	createdAt: number;
}

/**
 * Puts fragment packets back together into the original frame.
 *
 * Everything here comes from untrusted radios, so memory is bounded: at most
 * MAX_FRAGMENTS per set, MAX_PENDING_FRAGMENT_SETS sets and
 * MAX_BUFFERED_FRAGMENT_BYTES in total (oldest set evicted first). Only
 * announces and chat messages are kept; photos and voice notes other BitChat
 * users send are skipped. A fragment that contradicts its set is ignored, so
 * an injected one cannot destroy a set that is nearly complete.
 */
export class FragmentReassembler {
	private sets = new Map<string, FragmentSet>();
	private bufferedBytes = 0;
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	get pendingSets(): number {
		return this.sets.size;
	}

	get pendingBytes(): number {
		return this.bufferedBytes;
	}

	/** Feed one fragment packet; returns the full frame once all fragments arrived. */
	push(p: BitchatPacket): Uint8Array | null {
		if (p.type !== PACKET_FRAGMENT || p.compressed || p.payload.length <= FRAGMENT_HEADER) return null;
		const index = view(p.payload).getUint16(8);
		const total = view(p.payload).getUint16(10);
		const originalType = p.payload[12];
		if (total === 0 || total > MAX_FRAGMENTS || index >= total) return null;
		if (originalType !== PACKET_ANNOUNCE && originalType !== PACKET_MESSAGE) return null;

		this.expire();

		const key = toHex(p.senderID) + toHex(p.payload.subarray(0, 8));
		let set = this.sets.get(key);
		if (!set) {
			set = {
				chunks: new Array(total).fill(null),
				originalType,
				received: 0,
				bytes: 0,
				createdAt: this.now()
			};
			this.sets.set(key, set);
			while (this.sets.size > MAX_PENDING_FRAGMENT_SETS) this.dropOldest();
		}
		if (set.chunks.length !== total || set.originalType !== originalType) return null;
		if (set.chunks[index] !== null) return null; // duplicate

		const chunk = p.payload.subarray(FRAGMENT_HEADER);
		set.chunks[index] = chunk;
		set.received++;
		set.bytes += chunk.length;
		this.bufferedBytes += chunk.length;
		while (this.bufferedBytes > MAX_BUFFERED_FRAGMENT_BYTES && this.sets.size > 0) this.dropOldest();
		if (!this.sets.has(key) || set.received < total) return null;

		this.drop(key);
		return concat(set.chunks as Uint8Array[]);
	}

	/** Drop incomplete sets older than the timeout. */
	expire(): void {
		const now = this.now();
		for (const [key, set] of this.sets) {
			if (now - set.createdAt > FRAGMENT_TIMEOUT_MS) this.drop(key);
		}
	}

	clear(): void {
		this.sets.clear();
		this.bufferedBytes = 0;
	}

	private drop(key: string): void {
		const set = this.sets.get(key);
		if (!set) return;
		this.bufferedBytes -= set.bytes;
		this.sets.delete(key);
	}

	private dropOldest(): void {
		// Map iterates in insertion order, i.e. oldest first
		const oldest = this.sets.keys().next();
		if (!oldest.done) this.drop(oldest.value);
	}
}

// ── Notification stream ───────────────────────────────────────────────────────

/** A frame that stops arriving halfway is given up after this long. */
const FRAME_STALL_MS = 1_000;
const MAX_FRAME_BYTES = 128 * 1024;

/**
 * Cuts BLE notifications into frames. Usually one notification is one frame,
 * but nodes also split a long frame over several notifications.
 */
export class FrameAssembler {
	private buffer: Uint8Array = new Uint8Array(0);
	private lastChunkAt = 0;
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	push(chunk: Uint8Array): Uint8Array[] {
		const now = this.now();
		// Half a frame followed by a gap or by a complete frame: the rest was lost
		if (now - this.lastChunkAt > FRAME_STALL_MS || frameLength(chunk) === chunk.length) this.clear();
		this.lastChunkAt = now;
		this.buffer = concat([this.buffer, chunk]);

		const frames: Uint8Array[] = [];
		while (this.buffer.length > 0) {
			const length = frameLength(this.buffer);
			if (length === 'incomplete') break;
			if (length === 'invalid' || length > MAX_FRAME_BYTES) {
				// Padding after a frame, or garbage
				this.clear();
				break;
			}
			if (this.buffer.length < length) break;
			frames.push(this.buffer.slice(0, length));
			this.buffer = this.buffer.slice(length);
		}
		return frames;
	}

	clear(): void {
		this.buffer = new Uint8Array(0);
	}
}
