// BitChat wire format against the official cross-platform vectors
// (tests/fixtures/bitchat-wire-format.json, from permissionlesstech/bitchat). Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
	createPacket,
	decodeAnnouncement,
	decodePacket,
	encodeAnnouncement,
	encodePacket,
	FragmentReassembler,
	FRAGMENT_TIMEOUT_MS,
	FrameAssembler,
	LINK_LIMIT,
	MAX_ACKS_PER_ANNOUNCE,
	MAX_FILTER_ENTRIES,
	MAX_FRAGMENTS,
	MAX_NICKNAME_BYTES,
	MAX_PENDING_FRAGMENT_SETS,
	PACKET_ANNOUNCE,
	PACKET_FRAGMENT,
	PACKET_MESSAGE,
	packetToFrames,
	encodeHistoryRequest,
	peerIdFor,
	readPayload,
	signingBytes,
	signPacket,
	toHex,
	truncateUtf8,
	verifyAnnounce,
	verifyPacket
} from '../src/lib/bluetooth/bitchat.ts';
import { createIdentity } from '../src/lib/bluetooth/identity.ts';

const vectors = JSON.parse(
	readFileSync(new URL('./fixtures/bitchat-wire-format.json', import.meta.url), 'utf8')
);
const hex = (text) => new Uint8Array(Buffer.from(text, 'hex'));
const SENDER = hex('1122334455667788');

test('frames match the official vectors byte for byte', () => {
	for (const v of vectors.binaryProtocol.frames) {
		const packet = decodePacket(hex(v.paddedHex));
		assert.equal(packet.version, v.version, v.name);
		assert.equal(packet.type, v.type);
		assert.equal(packet.ttl, v.ttl);
		assert.equal(packet.timestamp, v.timestampMillis);
		assert.equal(packet.syncReply, v.isRSR);
		assert.equal(toHex(packet.senderID), v.senderID);
		assert.equal(packet.recipientID && toHex(packet.recipientID), v.recipientID);
		assert.equal(toHex(packet.payload), v.payloadHex);
		assert.equal(packet.signature && toHex(packet.signature), v.signatureHex);
		assert.deepEqual(packet.route?.map(toHex), v.route);
		assert.equal(toHex(encodePacket(packet)), v.unpaddedHex);
	}
});

test('truncated and unknown frames are refused', () => {
	const frame = hex(vectors.binaryProtocol.frames[2].unpaddedHex);
	for (let length = 0; length < frame.length; length++) {
		assert.equal(decodePacket(frame.subarray(0, length)), null, `${length} bytes`);
	}
	const future = frame.slice();
	future[0] = 3;
	assert.equal(decodePacket(future), null);
});

test('peer IDs and announces match the official vectors', async () => {
	assert.equal(toHex(await peerIdFor(hex(vectors.peerID.publicKeyHex))), vectors.peerID.shortPeerID);
	for (const v of vectors.announcementPacket.cases) {
		const decoded = decodeAnnouncement(hex(v.encodedHex));
		assert.equal(decoded.nickname, v.nickname, v.name);
		assert.equal(toHex(decoded.noiseKey), v.noisePublicKey);
		assert.equal(toHex(decoded.signingKey), v.signingPublicKey);
		assert.deepEqual(decoded.received, []);
	}
	const [minimal] = vectors.announcementPacket.cases;
	assert.equal(toHex(encodeAnnouncement(decodeAnnouncement(hex(minimal.encodedHex)))), minimal.encodedHex);
});

test('signatures from other platforms verify, compressed payloads included', async () => {
	const key = hex(vectors.inputs.signingPublicKey);
	for (const v of vectors.wirePayloadInterop.cases) {
		const packet = decodePacket(hex(v.wireFrameHex));
		assert.equal(toHex(signingBytes(packet)), v.signingPreimageHex, v.name);
		assert.equal(await verifyPacket(packet, key), true);
		assert.equal(new TextDecoder().decode(await readPayload(packet)), v.payloadUTF8);
		// A relay changes the TTL and may mark a replay; the signature still holds
		const relayed = { ...packet, ttl: v.relayTTL, syncReply: v.relayIsRSR };
		assert.equal(toHex(encodePacket(relayed)), v.relayedWireFrameHex);
		assert.equal(await verifyPacket(relayed, key), true);
		const tampered = { ...packet, timestamp: packet.timestamp + 1 };
		assert.equal(await verifyPacket(tampered, key), false);
	}
});

test('signing input is padded to the official block sizes', () => {
	for (const { inputLength, targetLength } of vectors.padding.signingBlockSizes) {
		const packet = createPacket(PACKET_MESSAGE, SENDER, new Uint8Array(inputLength - 22));
		// The padding length has to fit in a byte; otherwise nothing is padded
		const expected = targetLength - inputLength > 255 ? inputLength : targetLength;
		assert.equal(signingBytes(packet).length, expected, `${inputLength} bytes`);
	}
});

test('fragments match the official vectors and reassemble', () => {
	const v = vectors.fragmentation;
	const reassembler = new FragmentReassembler();
	let whole = null;
	for (const payload of v.fragmentPayloadsHex) {
		assert.equal(whole, null);
		whole = reassembler.push(createPacket(PACKET_FRAGMENT, SENDER, hex(payload)));
	}
	assert.equal(toHex(whole), v.innerFrameHex);
});

test('a decompression bomb and a lying size prefix are refused', async () => {
	const { deflateRawSync } = await import('node:zlib');
	const compressed = (body, size) => {
		const packet = createPacket(PACKET_MESSAGE, SENDER, new Uint8Array([size >> 8, size & 255, ...body]));
		return { ...packet, compressed: true };
	};
	const bomb = deflateRawSync(Buffer.alloc(5_000_000));
	assert.equal(await readPayload(compressed(bomb, 60_000)), null);
	assert.equal(await readPayload(compressed(deflateRawSync(Buffer.from('hi')), 3)), null);
	assert.equal(await readPayload(compressed([1, 2, 3], 3)), null);
	assert.equal((await readPayload(compressed(deflateRawSync(Buffer.from('hi')), 2))).length, 2);
});

test('a signed announce fits one write even with the longest name', async () => {
	const me = await createIdentity();
	for (const nickname of ['x'.repeat(100), 'é'.repeat(100), '🏠'.repeat(100)]) {
		const payload = encodeAnnouncement({ nickname, ...me, received: [] });
		const packet = await signPacket(createPacket(PACKET_ANNOUNCE, me.peerID, payload), me.privateKey);
		assert.ok(encodePacket(packet).length <= LINK_LIMIT);
		assert.ok(!decodeAnnouncement(payload).nickname.includes('\ufffd'));
	}
	assert.equal(truncateUtf8('aé🏠b', 6), 'aé');
	assert.ok(MAX_NICKNAME_BYTES >= 20);
});

test('announces prove their sender and carry confirmations', async () => {
	const me = await createIdentity();
	const other = await createIdentity();
	const received = Array.from({ length: MAX_ACKS_PER_ANNOUNCE + 3 }, (_, i) => i.toString(16).padStart(16, '0'));
	const payload = encodeAnnouncement({ nickname: 'Ana', ...me, received });
	const good = await signPacket(createPacket(PACKET_ANNOUNCE, me.peerID, payload), me.privateKey);
	const announcement = await verifyAnnounce(good);
	assert.equal(announcement.nickname, 'Ana');
	assert.deepEqual(announcement.received, received.slice(0, MAX_ACKS_PER_ANNOUNCE));

	const wrongId = await signPacket({ ...good, senderID: other.peerID }, me.privateKey);
	assert.equal(await verifyAnnounce(wrongId), null);
	const wrongKey = await signPacket(good, other.privateKey);
	assert.equal(await verifyAnnounce(wrongKey), null);
	assert.equal(await verifyAnnounce({ ...good, signature: undefined }), null);
});

test('a full history request stays within the size native nodes accept', () => {
	const known = (n) =>
		Array.from({ length: n }, (_, i) => ({
			hash: crypto.getRandomValues(new BigUint64Array(1))[0] >> 1n,
			timestamp: 1_764_460_800_000 + i
		}));
	const filterSize = (request) => new DataView(request.buffer).getUint16(12);
	for (let round = 0; round < 50; round++) {
		assert.ok(filterSize(encodeHistoryRequest(known(MAX_FILTER_ENTRIES + 20))) <= 400);
	}
	// Announces must not push messages out or limit the time covered
	const hasCursor = (request) => request.length > 14 + filterSize(request);
	assert.equal(hasCursor(encodeHistoryRequest(known(MAX_FILTER_ENTRIES), known(100))), false);
	assert.equal(hasCursor(encodeHistoryRequest(known(MAX_FILTER_ENTRIES + 1))), true);
});

// ── Fragments from untrusted radios ─────────────────────────────────────────

const bigPacket = (size) => createPacket(PACKET_MESSAGE, SENDER, crypto.getRandomValues(new Uint8Array(size)));

function fragment(id, index, total, chunk = new Uint8Array([1, 2, 3]), type = PACKET_MESSAGE) {
	const payload = new Uint8Array(13 + chunk.length);
	payload.set(id);
	new DataView(payload.buffer).setUint16(8, index);
	new DataView(payload.buffer).setUint16(10, total);
	payload[12] = type;
	payload.set(chunk, 13);
	return createPacket(PACKET_FRAGMENT, SENDER, payload);
}
const id = (n) => new Uint8Array([0, 0, 0, 0, 0, 0, n >> 8, n & 255]);

test('large packets round-trip in any order, every fragment within one write', () => {
	const packet = bigPacket(5000);
	const frames = packetToFrames(packet);
	assert.ok(frames.length > 1);
	const reassembler = new FragmentReassembler();
	let whole = null;
	for (const frame of frames.reverse()) {
		assert.ok(frame.length <= LINK_LIMIT);
		whole = reassembler.push(decodePacket(frame)) ?? whole;
		reassembler.push(decodePacket(frame)); // repeated by another relay
	}
	assert.deepEqual(whole, encodePacket(packet));
	assert.equal(packetToFrames(bigPacket(100)).length, 1);
	assert.throws(() => packetToFrames(bigPacket(60_000)));
});

test('an injected fragment cannot destroy or change a set', () => {
	const reassembler = new FragmentReassembler();
	reassembler.push(fragment(id(1), 0, 2, new Uint8Array([1])));
	assert.equal(reassembler.push(fragment(id(1), 1, 3, new Uint8Array([9]))), null);
	assert.equal(reassembler.push(fragment(id(1), 1, 2, new Uint8Array([9]), PACKET_ANNOUNCE)), null);
	assert.equal(reassembler.push(fragment(id(1), 0, 2, new Uint8Array([9]))), null);
	assert.deepEqual(reassembler.push(fragment(id(1), 1, 2, new Uint8Array([2]))), new Uint8Array([1, 2]));
});

test('fragment memory is bounded and expires', () => {
	let now = 0;
	const reassembler = new FragmentReassembler(() => now);
	for (let i = 0; i < 1000; i++) reassembler.push(fragment(id(i), 0, 2));
	assert.equal(reassembler.pendingSets, MAX_PENDING_FRAGMENT_SETS);
	now = FRAGMENT_TIMEOUT_MS + 1;
	reassembler.expire();
	assert.equal(reassembler.pendingSets, 0);
	assert.equal(reassembler.pendingBytes, 0);
	for (const bad of [fragment(id(1), 0, 0), fragment(id(1), 2, 2), fragment(id(1), 0, MAX_FRAGMENTS + 1)]) {
		assert.equal(reassembler.push(bad), null);
	}
	reassembler.push(fragment(id(1), 0, 2, new Uint8Array([1]), 0x22)); // a photo
	assert.equal(reassembler.pendingSets, 0);
});

test('notifications are cut into frames', () => {
	let now = 0;
	const assembler = new FrameAssembler(() => now);
	const a = encodePacket(bigPacket(300));
	const b = encodePacket(bigPacket(40));
	assert.deepEqual(assembler.push(b), [b]);
	assert.deepEqual(assembler.push(a.subarray(0, 200)), []);
	assert.deepEqual(assembler.push(a.subarray(200)), [a]);
	// Padded frames, as some versions send them
	assert.deepEqual(assembler.push(new Uint8Array([...b, ...new Uint8Array(20).fill(20)])), [b]);
	// The second half got lost: the next frame is unaffected
	assembler.push(a.subarray(0, 200));
	assert.deepEqual(assembler.push(b), [b]);
	assembler.push(a.subarray(0, 200));
	now = 5_000;
	assert.deepEqual(assembler.push(b.subarray(0, 30)), []);
	assert.deepEqual(assembler.push(b.subarray(30)), [b]);
});
