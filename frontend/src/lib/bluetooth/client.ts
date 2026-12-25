/**
 * A NeighbourGood participant on the BitChat mesh.
 *
 * Speaks the protocol over whatever link is attached and outlives it: known
 * peers, received packets and unsent texts carry over a reconnect. Has no
 * browser or Svelte dependencies, so tests run it against a simulated node.
 * The store (stores/mesh.ts) owns the Bluetooth link and what users see.
 */

import {
	createPacket,
	decodePacket,
	encodeAnnouncement,
	encodeHistoryRequest,
	FragmentReassembler,
	FrameAssembler,
	isBroadcast,
	knownPacket,
	MAX_ACKS_PER_ANNOUNCE,
	MAX_TTL,
	packetToFrames,
	PACKET_ANNOUNCE,
	PACKET_FRAGMENT,
	PACKET_MESSAGE,
	PACKET_REQUEST_SYNC,
	readPayload,
	signPacket,
	toHex,
	verifyAnnounce,
	verifyPacket,
	type BitchatPacket,
	type KnownPacket
} from './bitchat.ts';
import { FrameQueue } from './frame-queue.ts';
import type { MeshIdentity } from './identity.ts';

/** Nodes forget peers that stay silent, and then drop their messages. */
const ANNOUNCE_INTERVAL_MS = 20_000;
/** Nodes introduce themselves right after the connection; go on without it after this long. */
const HELLO_TIMEOUT_MS = 5_000;
/** Time for the node to verify our announce before it gets anything signed by us. */
const SETTLE_MS = 1_000;
/** Messages other nodes caught up on are not pushed to us, so ask regularly. */
const HISTORY_INTERVAL_MS = 30_000;
const PEER_TIMEOUT_MS = 90_000;
/** Nodes keep public messages this long. */
const HISTORY_MS = 6 * 60 * 60 * 1000;
const MAX_KNOWN_MESSAGES = 1_000;
const MAX_PEERS = 500;
/** Receivers wait a random moment before confirming, so one confirmation is enough. */
const ACK_DELAY_MS = [2_000, 6_000] as const;
/** Announces can get lost: confirm twice. */
const ACK_REPEATS = 2;
/** Nodes drop packets whose time is off by 2 minutes; a smaller difference needs no correction. */
const MAX_CLOCK_DRIFT_MS = 30_000;

export interface MeshClientEvents {
	/** A public chat message from someone else. */
	onText: (text: string) => void | Promise<void>;
	/** Nicknames of the peers currently around, by peer ID. */
	onPeers: (peers: Map<string, string>) => void;
	/** Peers confirmed receiving these messages (see ackIdFor in protocol.ts). */
	onDelivered: (ackIds: string[]) => void;
	/** The queued text with this ID went out. */
	onSent: (id: string) => void;
}

interface Peer {
	nickname: string;
	signingKey: Uint8Array;
	lastSeen: number;
	/** The latest announce, for the history filter. */
	announce: KnownPacket;
}

export interface MeshClientTimings {
	settleMs: number;
	ackDelayMs: readonly [number, number];
	frameGapMs?: number;
}

export class MeshClient {
	private readonly peers = new Map<string, Peer>();
	private readonly messages = new Map<bigint, KnownPacket>();
	private readonly outbox = new Map<string, string[]>();
	/** Confirmations to send: ack ID → remaining repeats. */
	private readonly acks = new Map<string, number>();
	private readonly fragments = new FragmentReassembler();
	private frames = new FrameAssembler();
	private inbox: Promise<void> = Promise.resolve();
	private link: FrameQueue | null = null;
	private flushing = false;
	private lastTimestamp = 0;
	private lastAnnounceAt = 0;
	private lastHistoryAt = 0;
	/** The phone we are connected to: the first direct neighbour to introduce itself. */
	private nodeID: string | null = null;
	/** Difference between the node's clock and ours when it matters. */
	private clockOffset = 0;
	/** Our own latest announce. Some nodes would otherwise send it back every time. */
	private ownAnnounce: KnownPacket | null = null;
	private nodeHeard: () => void = () => {};
	private tickTimer: ReturnType<typeof setInterval> | null = null;
	private ackTimer: ReturnType<typeof setTimeout> | null = null;

	private readonly identity: MeshIdentity;
	private readonly nickname: () => string;
	private readonly events: MeshClientEvents;
	private readonly timings: MeshClientTimings;

	constructor(
		identity: MeshIdentity,
		nickname: () => string,
		events: MeshClientEvents,
		timings: MeshClientTimings = { settleMs: SETTLE_MS, ackDelayMs: ACK_DELAY_MS }
	) {
		this.identity = identity;
		this.nickname = nickname;
		this.events = events;
		this.timings = timings;
	}

	// ── Link ──────────────────────────────────────────────────────────────────

	/** Start talking over a fresh link: introduce ourselves, catch up, send what waited. */
	async attach(write: (frame: Uint8Array) => Promise<void>): Promise<void> {
		this.detach();
		const link = new FrameQueue(write, this.timings.frameGapMs);
		this.link = link;
		this.nodeID = null;
		const hello = new Promise<void>((resolve) => (this.nodeHeard = resolve));
		const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
		const offset = this.clockOffset;
		await this.announce();
		await Promise.race([hello, sleep(HELLO_TIMEOUT_MS)]);
		if (this.link !== link) return;
		// The node's own announce showed our clock is off: it dropped ours
		if (Math.abs(this.clockOffset - offset) > MAX_CLOCK_DRIFT_MS) await this.announce();
		await sleep(this.timings.settleMs);
		if (this.link !== link) return;
		this.tickTimer = setInterval(() => this.tick(), ANNOUNCE_INTERVAL_MS);
		await this.requestHistory();
		await this.flush();
	}

	/** The link is gone. */
	detach(): void {
		this.link?.clear();
		this.link = null;
		if (this.tickTimer) clearInterval(this.tickTimer);
		if (this.ackTimer) clearTimeout(this.ackTimer);
		this.tickTimer = null;
		this.ackTimer = null;
		this.frames = new FrameAssembler();
		this.fragments.clear();
	}

	private async tick(): Promise<void> {
		this.reportPeers();
		try {
			await this.announce();
			if (this.acks.size > 0) await this.announce([...this.acks.keys()]);
			if (Date.now() - this.lastHistoryAt >= HISTORY_INTERVAL_MS) await this.requestHistory();
			await this.flush();
		} catch {
			// The link reports its own failure; anything unsent goes out next time
		}
	}

	/** Timestamps never repeat: nodes tell packets apart by them. */
	private timestamp(): number {
		this.lastTimestamp = Math.max(this.lastTimestamp + 1, Date.now() + this.clockOffset);
		return this.lastTimestamp;
	}

	private async write(packet: BitchatPacket): Promise<void> {
		if (!this.link) throw new Error('Not connected to the mesh');
		await this.link.send(packetToFrames(packet));
	}

	private async writeSigned(type: number, payload: Uint8Array, ttl?: number): Promise<KnownPacket> {
		const packet = createPacket(type, this.identity.peerID, payload, { ttl, timestamp: this.timestamp() });
		await this.write(await signPacket(packet, this.identity.privateKey));
		return knownPacket(packet, payload);
	}

	private async announce(ackIds: string[] = []): Promise<void> {
		const received = ackIds.slice(0, MAX_ACKS_PER_ANNOUNCE);
		const payload = encodeAnnouncement({
			nickname: this.nickname(),
			noiseKey: this.identity.noiseKey,
			signingKey: this.identity.signingKey,
			received
		});
		this.ownAnnounce = await this.writeSigned(PACKET_ANNOUNCE, payload);
		this.lastAnnounceAt = Date.now();
		for (const id of received) {
			const left = (this.acks.get(id) ?? 1) - 1;
			if (left > 0) this.acks.set(id, left);
			else this.acks.delete(id);
		}
	}

	private async requestHistory(): Promise<void> {
		const oldest = Date.now() - HISTORY_MS;
		for (const [hash, known] of this.messages) {
			if (known.timestamp < oldest) this.messages.delete(hash);
		}
		const announces = [...this.peers.values()].map((p) => p.announce);
		if (this.ownAnnounce) announces.push(this.ownAnnounce);
		this.lastHistoryAt = Date.now();
		await this.writeSigned(PACKET_REQUEST_SYNC, encodeHistoryRequest([...this.messages.values()], announces), 0);
	}

	// ── Sending ───────────────────────────────────────────────────────────────

	/**
	 * Queue public chat messages that belong together. What cannot go out now is
	 * sent once the link is back. Throws when a text is too large to ever be sent.
	 */
	send(id: string, texts: string[]): void {
		for (const text of texts) {
			// Throws for texts over the fragment limit
			packetToFrames(createPacket(PACKET_MESSAGE, this.identity.peerID, new TextEncoder().encode(text)));
		}
		this.outbox.set(id, texts);
		this.flush().catch(() => {});
	}

	/** Forget a queued text, e.g. because it reached the server in the meantime. */
	unqueue(id: string): void {
		this.outbox.delete(id);
	}

	private async flush(): Promise<void> {
		// Not before attach() settled, and one at a time to keep the order
		if (!this.tickTimer || this.flushing) return;
		this.flushing = true;
		try {
			while (this.outbox.size > 0) {
				if (Date.now() - this.lastAnnounceAt > ANNOUNCE_INTERVAL_MS + 10_000) await this.announce();
				const [id, texts] = this.outbox.entries().next().value!;
				for (const text of texts) {
					this.rememberMessage(await this.writeSigned(PACKET_MESSAGE, new TextEncoder().encode(text)));
				}
				this.outbox.delete(id);
				this.events.onSent(id);
			}
		} finally {
			this.flushing = false;
		}
	}

	/** Confirm a message to its sender, unless another peer does so first. */
	acknowledge(ackId: string): void {
		this.acks.set(ackId, ACK_REPEATS);
		if (this.ackTimer || !this.link) return;
		const [min, max] = this.timings.ackDelayMs;
		this.ackTimer = setTimeout(
			() => {
				this.ackTimer = null;
				if (this.acks.size > 0) this.announce([...this.acks.keys()]).catch(() => {});
			},
			min + Math.random() * (max - min)
		);
	}

	// ── Receiving ─────────────────────────────────────────────────────────────

	/** Feed one BLE notification. Packets are handled strictly in order. */
	receive(chunk: Uint8Array): Promise<void> {
		for (const frame of this.frames.push(chunk)) {
			this.inbox = this.inbox.then(() => this.handleFrame(frame)).catch(() => {});
		}
		return this.inbox;
	}

	private async handleFrame(frame: Uint8Array): Promise<void> {
		let packet = decodePacket(frame);
		if (packet?.type === PACKET_FRAGMENT) {
			const outer = packet;
			const whole = this.fragments.push(outer);
			packet = whole && decodePacket(whole);
			// Only the fragments carry the reply mark and the hops travelled
			if (packet) packet = { ...packet, ttl: outer.ttl, syncReply: packet.syncReply || outer.syncReply };
		}
		if (!packet || !isBroadcast(packet)) return;
		const sender = toHex(packet.senderID);
		if (sender === toHex(this.identity.peerID)) return;
		if (packet.type === PACKET_ANNOUNCE) await this.handleAnnounce(packet, sender);
		else if (packet.type === PACKET_MESSAGE) await this.handleMessage(packet, sender);
	}

	private async handleAnnounce(packet: BitchatPacket, sender: string): Promise<void> {
		const announcement = await verifyAnnounce(packet);
		if (!announcement) return;
		const peer = this.peers.get(sender);
		// Noise keys are public, so anyone could announce someone else's: the first signing key counts
		if (peer && toHex(peer.signingKey) !== toHex(announcement.signingKey)) return;

		// Android nodes don't mark replays, but nothing live arrives with TTL 0
		const replayed = packet.syncReply || packet.ttl === 0;
		if (packet.ttl === MAX_TTL && !replayed) this.nodeID ??= sender;
		if (sender === this.nodeID && !replayed) {
			this.adjustClock(packet.timestamp - Date.now());
			this.nodeHeard();
		}
		this.peers.delete(sender);
		this.peers.set(sender, {
			nickname: announcement.nickname,
			signingKey: announcement.signingKey,
			lastSeen: replayed ? Math.min(packet.timestamp - this.clockOffset, Date.now()) : Date.now(),
			announce: await knownPacket(packet, (await readPayload(packet))!)
		});
		if (this.peers.size > MAX_PEERS) this.peers.delete(this.peers.keys().next().value!);
		this.reportPeers();

		if (announcement.received.length > 0) {
			for (const id of announcement.received) this.acks.delete(id);
			this.events.onDelivered(announcement.received);
		}
	}

	private async handleMessage(packet: BitchatPacket, sender: string): Promise<void> {
		const payload = await readPayload(packet);
		if (!payload) return;
		const known = await knownPacket(packet, payload);
		if (this.messages.has(known.hash)) return;
		// A sender whose announce we missed is let through: this signature only ties
		// packets to a peer ID nobody sees. Who wrote NG data is proven by the
		// author's own signature inside it, which the server checks on sync.
		const peer = this.peers.get(sender);
		if (peer && !(await verifyPacket(packet, peer.signingKey))) return;

		this.rememberMessage(known);
		await this.events.onText(new TextDecoder().decode(payload));
	}

	private rememberMessage(known: KnownPacket): void {
		this.messages.set(known.hash, known);
		if (this.messages.size > MAX_KNOWN_MESSAGES) this.messages.delete(this.messages.keys().next().value!);
	}

	private adjustClock(drift: number): void {
		const offset = Math.abs(drift) > MAX_CLOCK_DRIFT_MS ? drift : 0;
		// Otherwise the last timestamp would hold us at the previous phone's faster clock
		if (Math.abs(offset - this.clockOffset) > MAX_CLOCK_DRIFT_MS) this.lastTimestamp = 0;
		this.clockOffset = offset;
	}

	private reportPeers(): void {
		const cutoff = Date.now() - PEER_TIMEOUT_MS;
		const around = [...this.peers].filter(([, peer]) => peer.lastSeen > cutoff);
		this.events.onPeers(new Map(around.map(([id, peer]) => [id, peer.nickname])));
	}
}
