/**
 * A simulated BitChat phone, for testing the web client without radios.
 *
 * Follows the rules of the native apps that decide whether a third-party client
 * works: complete frames only, 2 minutes of clock tolerance, nothing from
 * senders without a verified announce, 6 hours of history, and replays in
 * answer to a sync request. Shares no code with src/lib/bluetooth on purpose,
 * so a mistake in the codec there cannot cancel itself out here.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const ANNOUNCE = 0x01;
const MESSAGE = 0x02;
const FRAGMENT = 0x20;
const REQUEST_SYNC = 0x21;
const RELAYED = new Set([ANNOUNCE, MESSAGE, FRAGMENT]);
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function decode(input) {
	const b = Buffer.from(input);
	if (b.length < 22 || b[0] !== 1) return null;
	const flags = b[11];
	const length = b.readUInt16BE(12);
	let at = 14;
	const take = (n) => b.subarray(at, (at += n));
	const p = { type: b[1], ttl: b[2], timestamp: Number(b.readBigUInt64BE(3)), rsr: !!(flags & 0x10) };
	p.compressed = !!(flags & 0x04);
	p.sender = Buffer.from(take(8));
	p.recipient = flags & 0x01 ? Buffer.from(take(8)) : null;
	p.payload = Buffer.from(take(length));
	p.signature = flags & 0x02 ? Buffer.from(take(64)) : null;
	p.size = at;
	return at > b.length ? null : p;
}

export function encode(p) {
	const head = Buffer.alloc(14);
	head[0] = 1;
	head[1] = p.type;
	head[2] = p.ttl;
	head.writeBigUInt64BE(BigInt(p.timestamp), 3);
	head[11] = (p.recipient ? 1 : 0) | (p.signature ? 2 : 0) | (p.compressed ? 4 : 0) | (p.rsr ? 0x10 : 0);
	head.writeUInt16BE(p.payload.length, 12);
	return Buffer.concat([head, p.sender, p.recipient ?? Buffer.alloc(0), p.payload, p.signature ?? Buffer.alloc(0)]);
}

function preimage(p) {
	const raw = encode({ ...p, ttl: 0, rsr: false, signature: null });
	const block = [256, 512, 1024, 2048].find((s) => raw.length + 16 <= s) ?? raw.length;
	const missing = block - raw.length;
	return missing > 0 && missing <= 255 ? Buffer.concat([raw, Buffer.alloc(missing, missing)]) : raw;
}

function verify(p, rawKey) {
	if (!p.signature) return false;
	const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, rawKey]), format: 'der', type: 'spki' });
	return crypto.verify(null, preimage(p), key, p.signature);
}

const sha = (b) => crypto.createHash('sha256').update(b).digest();

function packetId(p) {
	const ts = Buffer.alloc(8);
	ts.writeBigUInt64BE(BigInt(p.timestamp));
	const payload = p.compressed ? zlib.inflateRawSync(p.payload.subarray(2)) : p.payload;
	return sha(Buffer.concat([Buffer.from([p.type]), p.sender, ts, payload])).subarray(0, 16);
}

/** Values in a Golomb-coded set, the way the native decoder reads it. */
function readFilter(data, p) {
	const bits = [...data].flatMap((byte) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (byte >> i) & 1));
	const values = new Set();
	let at = 0;
	let acc = 0;
	for (;;) {
		let q = 0;
		while (bits[at] === 1) {
			q++;
			at++;
		}
		if (at + 1 + p > bits.length) return values;
		at++;
		let r = 0;
		for (let i = 0; i < p; i++) r = (r << 1) | bits[at++];
		acc += (q << p) + r + 1;
		values.add(acc);
	}
}

export class SimNode {
	/**
	 * notifySize: longest notification; longer frames are split over several.
	 * writeLimit: longest write accepted (Android ignores longer ones).
	 * platform: the apps answer sync requests differently, see answerSync.
	 */
	constructor(
		nickname,
		{ notifySize = 512, writeLimit = 182, now = Date.now, announceEvery = 15_000, platform = 'ios' } = {}
	) {
		this.platform = platform;
		this.nickname = nickname;
		this.notifySize = notifySize;
		this.writeLimit = writeLimit;
		this.now = now;
		this.noiseKey = crypto.randomBytes(32);
		const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
		this.privateKey = privateKey;
		this.signingKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
		this.id = sha(this.noiseKey).subarray(0, 8);
		/** Connected web clients and other phones: name → (packet) => void */
		this.links = new Map();
		this.peers = new Map();
		this.seen = new Set();
		this.history = [];
		this.sets = new Map();
		/** Chat lines a user of the BitChat app would read. */
		this.chat = [];
		this.hidden = [];
		/** Why frames were dropped, for assertions. */
		this.dropped = [];
		this.timer = announceEvery ? setInterval(() => this.announce(), announceEvery) : null;
		this.timer?.unref();
	}

	stop() {
		clearInterval(this.timer);
		this.links.clear();
	}

	/** Connect a web client. Returns the write function of its characteristic. */
	connectClient(name, onNotification) {
		this.links.set(name, (packet) => {
			for (const frame of this.framesFor(packet)) {
				for (let i = 0; i < frame.length; i += this.notifySize) {
					onNotification(new Uint8Array(frame.subarray(i, i + this.notifySize)));
				}
			}
		});
		this.announce();
		return (bytes) => {
			if (!this.links.has(name)) throw new Error('GATT Server is disconnected.');
			if (bytes.length > this.writeLimit) return this.drop('long write');
			const packet = decode(bytes);
			if (!packet || packet.size !== bytes.length) return this.drop('incomplete frame');
			this.receive(packet, name);
		};
	}

	/** Two phones in radio range of each other. */
	connectNode(other) {
		this.links.set(other.nickname, (packet) => setImmediate(() => other.receive({ ...packet }, this.nickname)));
		other.links.set(this.nickname, (packet) => setImmediate(() => this.receive({ ...packet }, other.nickname)));
		this.announce();
		other.announce();
	}

	disconnect(name) {
		this.links.delete(name);
	}

	drop(reason) {
		this.dropped.push(reason);
	}

	framesFor(packet) {
		const frame = encode(packet);
		if (frame.length <= 512) return [frame];
		const id = crypto.randomBytes(8);
		const size = 400;
		const total = Math.ceil(frame.length / size);
		return Array.from({ length: total }, (_, i) => {
			const head = Buffer.alloc(13);
			id.copy(head);
			head.writeUInt16BE(i, 8);
			head.writeUInt16BE(total, 10);
			head[12] = packet.type;
			const payload = Buffer.concat([head, frame.subarray(i * size, (i + 1) * size)]);
			return encode({ ...packet, type: FRAGMENT, payload, signature: null, compressed: false });
		});
	}

	sign(type, payload, ttl = 7) {
		const packet = { type, ttl, timestamp: this.now(), sender: this.id, recipient: null, payload, rsr: false };
		packet.signature = crypto.sign(null, preimage(packet), this.privateKey);
		return packet;
	}

	announce() {
		const tlv = (type, value) => Buffer.concat([Buffer.from([type, value.length]), value]);
		const payload = Buffer.concat([
			tlv(1, Buffer.from(this.nickname)),
			tlv(2, this.noiseKey),
			tlv(3, this.signingKey),
			tlv(5, Buffer.from([0x01]))
		]);
		this.send(this.sign(ANNOUNCE, payload));
	}

	/** The phone's user types a chat message. */
	say(text) {
		this.send(this.sign(MESSAGE, Buffer.from(text)));
	}

	send(packet, except = null) {
		if (packet.type === MESSAGE || packet.type === ANNOUNCE) this.remember(packet);
		this.seen.add(packetId(packet).toString('hex'));
		for (const [name, deliver] of this.links) if (name !== except) deliver(packet);
	}

	remember(packet) {
		if (packet.type === ANNOUNCE) {
			this.history = this.history.filter((p) => p.type !== ANNOUNCE || !p.sender.equals(packet.sender));
		}
		this.history.push(packet);
	}

	receive(packet, from) {
		if (!packet.rsr && Math.abs(packet.timestamp - this.now()) > 120_000) return this.drop('clock skew');
		if (packet.sender.equals(this.id)) return;
		if (packet.type === REQUEST_SYNC) return this.answerSync(packet, from);
		if (!RELAYED.has(packet.type)) return this.drop(`unknown type ${packet.type}`);
		const key = packetId(packet).toString('hex');
		if (this.seen.has(key)) return;
		this.seen.add(key);

		if (packet.type === FRAGMENT) {
			const whole = this.reassemble(packet);
			if (whole?.type === REQUEST_SYNC) return this.answerSync(whole, from);
			if (whole && !this.accept(whole, null)) return;
		} else if (!this.accept(packet, packet.ttl === 7 ? from : null)) {
			return;
		}
		if (packet.ttl <= 1) return;
		for (const [name, deliver] of this.links) {
			if (name !== from) deliver({ ...packet, ttl: packet.ttl - 1 });
		}
	}

	/** Process an announce or message; false when it must not be passed on. */
	accept(packet, neighbour) {
		const hex = packet.sender.toString('hex');
		const payload = packet.compressed ? zlib.inflateRawSync(packet.payload.subarray(2)) : packet.payload;
		if (packet.type === ANNOUNCE) {
			const fields = {};
			for (let i = 0; i < payload.length; i += 2 + payload[i + 1]) {
				fields[payload[i]] = payload.subarray(i + 2, i + 2 + payload[i + 1]);
			}
			const known = this.peers.get(hex);
			if (!fields[1] || !fields[2] || !fields[3]) return this.drop('incomplete announce') ?? false;
			if (!sha(fields[2]).subarray(0, 8).equals(packet.sender)) return this.drop('peer ID mismatch') ?? false;
			if (known && !known.signingKey.equals(fields[3])) return this.drop('signing key changed') ?? false;
			if (!verify(packet, fields[3])) return this.drop('bad announce signature') ?? false;
			this.peers.set(hex, {
				nickname: fields[1].toString(),
				signingKey: Buffer.from(fields[3]),
				direct: neighbour ?? known?.direct ?? null
			});
		} else {
			const peer = this.peers.get(hex);
			if (!peer) return this.drop('unknown sender') ?? false;
			if (!verify(packet, peer.signingKey)) return this.drop('bad message signature') ?? false;
			const text = payload.toString();
			// Android hides messages over its 1200 characters per minute and sender
			if (this.platform === 'android' && text.length > 1200) this.hidden.push(text);
			else this.chat.push({ from: peer.nickname, text });
		}
		this.remember({ ...packet, rsr: false });
		return true;
	}

	reassemble(fragment) {
		const key = fragment.payload.toString('hex', 0, 8);
		const total = fragment.payload.readUInt16BE(10);
		if (total > 256) return this.drop('too many fragments') ?? null;
		const set = this.sets.get(key) ?? new Map();
		this.sets.set(key, set);
		set.set(fragment.payload.readUInt16BE(8), fragment.payload.subarray(13));
		if (set.size < total) return null;
		this.sets.delete(key);
		return decode(Buffer.concat(Array.from({ length: total }, (_, i) => set.get(i))));
	}

	answerSync(request, from) {
		const peer = this.peers.get(request.sender.toString('hex'));
		if (!peer) return this.drop('sync from unknown sender');
		if (!verify(request, peer.signingKey)) return this.drop('bad sync signature');
		if (request.ttl !== 0) return this.drop('sync request with ttl');
		const fields = {};
		for (let i = 0; i + 3 <= request.payload.length; ) {
			const length = request.payload.readUInt16BE(i + 1);
			fields[request.payload[i]] = request.payload.subarray(i + 3, i + 3 + length);
			i += 3 + length;
		}
		const p = fields[1]?.[0];
		const m = fields[2]?.readUInt32BE(0);
		if (!p || !m || !fields[3]) return this.drop('bad sync request');
		const have = readFilter(fields[3], p);
		const since = fields[5] ? Number(fields[5].readBigUInt64BE(0)) : 0;
		// iOS leaves out the requester's own packets and marks replays; Android does
		// neither. iOS always offers announces, Android only recent ones
		const ios = this.platform === 'ios';
		const missing = this.history.filter((packet) => {
			if (ios && packet.sender.equals(request.sender)) return false;
			if (packet.timestamp < since && !(ios && packet.type === ANNOUNCE)) return false;
			if (packet.type === MESSAGE && packet.timestamp < this.now() - 6 * 3600 * 1000) return false;
			const hash = sha(packetId(packet)).readBigUInt64BE(0) & 0x7fffffffffffffffn;
			return !have.has(Number(hash % BigInt(m)) || 1);
		});
		this.lastSync = { from, sent: missing.length };
		missing.sort((a, b) => a.type - b.type);
		for (const packet of missing) this.links.get(from)?.({ ...packet, ttl: 0, rsr: ios });
	}
}
