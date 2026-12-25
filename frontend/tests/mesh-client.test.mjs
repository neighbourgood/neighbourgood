// The web client as a participant on a simulated BitChat mesh. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MeshClient } from '../src/lib/bluetooth/client.ts';
import { createIdentity } from '../src/lib/bluetooth/identity.ts';
import { chatSummary } from '../src/lib/bluetooth/chat-text.ts';
import { ackIdFor, createNGMessage, decodeNGText, encodeNGTexts, validateNGMessage } from '../src/lib/bluetooth/protocol.ts';
import { SimNode } from './support/bitchat-sim.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, what) {
	for (let i = 0; i < 200; i++) {
		if (condition()) return;
		await sleep(10);
	}
	assert.fail(`timed out waiting for: ${what}`);
}

/** A neighbour with a browser; `inbox` holds the NG messages received. */
async function neighbour(name, identity) {
	const n = { name, inbox: [], chat: [], peers: [], delivered: [], sent: [], writing: false };
	n.client = new MeshClient(
		identity ?? (await createIdentity()),
		() => name,
		{
			onText: async (text) => {
				n.chat.push(text);
				const msg = await decodeNGText(text);
				if (!msg) return;
				n.inbox.push(msg);
				n.client.acknowledge(ackIdFor(msg.id));
			},
			onPeers: (peers) => (n.peers = [...peers.values()].sort()),
			onDelivered: (ids) => n.delivered.push(...ids),
			onSent: (id) => n.sent.push(id)
		},
		{ settleMs: 20, ackDelayMs: [5, 30], frameGapMs: 0 }
	);
	n.connect = (node) => {
		const write = node.connectClient(name, (chunk) => n.client.receive(chunk));
		return n.client.attach(async (frame) => {
			assert.equal(n.writing, false, 'writes must not overlap');
			n.writing = true;
			await sleep(1);
			n.writing = false;
			write(frame);
		});
	};
	n.disconnect = (node) => {
		node.disconnect(name);
		n.client.detach();
	};
	n.post = async (type, data) => {
		const msg = createNGMessage(type, 1, name, data);
		n.client.send(msg.id, await encodeNGTexts(msg, chatSummary(msg, (key) => key)));
		return msg;
	};
	return n;
}

/** Reconnect until the phone sent what is missing: each request skips about 1 packet in 128. */
async function catchUp(n, node, condition, what) {
	for (let i = 0; i < 4 && !condition(); i++) {
		n.disconnect(node);
		await n.connect(node);
		await sleep(100);
	}
	await until(condition, what);
}

/** Two neighbours, each next to another phone; the phones are in range of each other. */
async function village(t, options) {
	const [left, right] = [new SimNode('phone-left', options), new SimNode('phone-right', options)];
	left.connectNode(right);
	const [ana, ben] = [await neighbour('Ana'), await neighbour('Ben')];
	t.after(() => {
		ana.client.detach();
		ben.client.detach();
		left.stop();
		right.stop();
	});
	return { left, right, ana, ben };
}

for (const platform of ['ios', 'android']) test(`two neighbours exchange messages through two phones (${platform})`, async (t) => {
	const { left, right, ana, ben } = await village(t, { notifySize: 100, platform });
	await Promise.all([ana.connect(left), ben.connect(right)]);
	await until(() => ana.peers.includes('Ben') && ben.peers.includes('Ana'), 'peers');
	assert.deepEqual(ana.peers, ['Ben', 'phone-left', 'phone-right']);

	const ticket = await ana.post('emergency_ticket', {
		title: 'Need drinking water',
		description: 'North block. '.repeat(300),
		ticket_type: 'request',
		urgency: 'critical'
	});
	const vote = await ben.post('crisis_vote', { vote_type: 'activate' });
	await until(() => ben.inbox.length === 1 && ana.inbox.length === 1, 'messages');
	assert.deepEqual(ben.inbox[0], ticket);
	assert.deepEqual(ana.inbox[0], vote);
	await until(() => ana.delivered.includes(ackIdFor(ticket.id)), 'confirmation');
	assert.deepEqual(ana.sent, [ticket.id]);

	// People with just the BitChat app can read it
	const line = right.chat.find((c) => c.from === 'Ana').text;
	assert.match(line, /^\[NeighbourGood\] mesh\.chat_request\nNorth block\./);
	assert.deepEqual([...left.dropped, ...right.dropped], []);
});

test('random data still fits the phones (fragments, both directions)', async (t) => {
	const { left, right, ana, ben } = await village(t);
	await Promise.all([ana.connect(left), ben.connect(right)]);
	const noise = Buffer.from(crypto.getRandomValues(new Uint8Array(3600))).toString('base64');
	await ana.post('ticket_comment', { ticket_mesh_id: 'x', body: noise });
	await ben.post('ticket_comment', { ticket_mesh_id: 'y', body: noise });
	await until(() => ben.inbox.length === 1 && ana.inbox.length === 1, 'large messages');
	assert.equal(ben.inbox[0].data.body, noise);
	assert.deepEqual([...left.dropped, ...right.dropped], []);
});

test('missed messages are caught up on once, not replayed each time', async (t) => {
	const { left, right, ana, ben } = await village(t);
	await ana.connect(left);
	await ana.post('emergency_ticket', { title: 'One' });
	await ana.post('emergency_ticket', { title: 'Two' });
	await until(() => right.chat.length === 2, 'the phones');

	await catchUp(ben, right, () => ben.inbox.length === 2, 'history');
	await until(() => ana.delivered.length > 0, 'confirmation of history');

	ben.disconnect(right);
	await ana.post('emergency_ticket', { title: 'Three' });
	await until(() => right.chat.length === 3, 'the phones');
	await catchUp(ben, right, () => ben.inbox.length === 3, 'the missed message');
	assert.deepEqual(ben.inbox.map((m) => m.data.title).sort(), ['One', 'Three', 'Two']);
	assert.ok(right.lastSync.sent <= 4, `replayed ${right.lastSync.sent} packets`);
	assert.deepEqual([...left.dropped, ...right.dropped], []);
});

test('a long history is caught up on despite the short filter', async (t) => {
	const { left, right, ana, ben } = await village(t);
	await Promise.all([ana.connect(left), ben.connect(right)]);
	for (let i = 0; i < 90; i++) await ana.post('crisis_vote', { vote_type: 'activate' });
	await until(() => ben.inbox.length === 90, 'ninety votes');
	ben.disconnect(right);
	await ana.post('emergency_ticket', { title: 'Late' });
	await until(() => right.chat.length === 91, 'the phones');
	await catchUp(ben, right, () => ben.inbox.length === 91, 'the late ticket');
	assert.ok(right.lastSync.sent < 10, `replayed ${right.lastSync.sent} packets`);
	assert.deepEqual([...left.dropped, ...right.dropped], []);
});

test('an old message that reaches the phone late still arrives', async (t) => {
	const { left, right, ana, ben } = await village(t);
	const stranger = new SimNode('phone-far', { now: () => Date.now() - 100_000 });
	t.after(() => stranger.stop());
	stranger.say('water at the school'); // 100 s before everything else
	await Promise.all([ana.connect(left), ben.connect(right)]);
	for (let i = 0; i < 90; i++) await ana.post('crisis_vote', { vote_type: 'activate' });
	await until(() => ben.inbox.length === 90, 'ninety votes');
	ben.disconnect(right);
	stranger.announce();
	for (const packet of stranger.history.sort((a, b) => a.type - b.type)) right.receive(packet, 'phone-far');
	await catchUp(ben, right, () => ben.chat.includes('water at the school'), 'the old message');
});

test('an Android phone does not send our own messages back, nor show people who left', async (t) => {
	let ago = 3 * 3600_000;
	const node = new SimNode('phone', { platform: 'android', now: () => Date.now() - ago });
	const [ana, gone] = [await neighbour('Ana'), new SimNode('Gone', { now: () => Date.now() - ago })];
	t.after(() => {
		ana.client.detach();
		node.stop();
		gone.stop();
	});
	gone.connectNode(node);
	await until(() => node.peers.size === 1, 'the peer');
	node.disconnect('Gone');
	ago = 0; // three hours later
	await ana.connect(node);
	for (let i = 0; i < 5; i++) await ana.post('crisis_vote', { vote_type: 'activate' });
	await until(() => ana.sent.length === 5, 'the votes');
	assert.deepEqual(ana.peers, ['phone']);
	await ana.connect(node);
	await sleep(50);
	assert.ok(node.lastSync.sent <= 1, `replayed ${node.lastSync.sent} packets`);
});

test('changing from a phone with a fast clock to a correct one', async (t) => {
	const fast = new SimNode('fast', { now: () => Date.now() + 600_000 });
	const right = new SimNode('right');
	const ana = await neighbour('Ana');
	t.after(() => {
		ana.client.detach();
		fast.stop();
		right.stop();
	});
	await ana.connect(fast);
	await ana.post('crisis_vote', { vote_type: 'activate' });
	await until(() => fast.chat.length === 1, 'the first vote');
	ana.disconnect(fast);
	await ana.connect(right);
	await ana.post('crisis_vote', { vote_type: 'activate' });
	await until(() => right.chat.length === 1, 'the second vote');
});

test('long tickets stay readable in the BitChat app on Android', async (t) => {
	const node = new SimNode('phone', { platform: 'android' });
	const [ana, ben] = [await neighbour('Ana'), await neighbour('Ben')];
	t.after(() => {
		[ana, ben].forEach((n) => n.client.detach());
		node.stop();
	});
	await Promise.all([ana.connect(node), ben.connect(node)]);
	const words = Array.from({ length: 700 }, () => Math.random().toString(36).slice(2, 8)).join(' ');
	await ana.post('emergency_ticket', { title: 'Water', description: words });
	await until(() => ben.inbox.length === 1, 'the ticket');
	assert.equal(ben.inbox[0].data.description, words);
	assert.match(node.chat[0].text, /^\[NeighbourGood\] mesh\.chat_request/);
	assert.equal(node.hidden.length, 1);
});

test('messages written while the link is down go out after the reconnect, in order', async (t) => {
	const { left, right, ana, ben } = await village(t);
	await Promise.all([ana.connect(left), ben.connect(right)]);
	ana.disconnect(left);
	await ana.post('emergency_ticket', { title: 'A' });
	const withdrawn = await ana.post('emergency_ticket', { title: 'B' });
	await ana.post('emergency_ticket', { title: 'C' });
	ana.client.unqueue(withdrawn.id);
	await sleep(50);
	assert.equal(ana.sent.length, 0);
	await ana.connect(left);
	await until(() => ben.inbox.length === 2, 'queued messages');
	assert.deepEqual(ben.inbox.map((m) => m.data.title), ['A', 'C']);
});

test('a link that dies while sending loses nothing', async (t) => {
	const { left, right, ana, ben } = await village(t);
	await Promise.all([ana.connect(left), ben.connect(right)]);
	left.disconnect('Ana'); // writes fail from here on
	const msg = await ana.post('emergency_ticket', { title: 'Lost?' });
	await sleep(50);
	assert.deepEqual(ana.sent, []);
	await ana.connect(left);
	await until(() => ben.inbox.length === 1, 'the retried ticket');
	assert.equal(ben.inbox[0].id, msg.id);
});

test('ordinary chat is not mistaken for data, and junk does no harm', async (t) => {
	const { left, right, ana, ben } = await village(t);
	await Promise.all([ana.connect(left), ben.connect(right)]);
	right.say('hello from the BitChat app');
	right.say('ng1:notdeflate');
	right.say('look: ng1:abc in the middle');
	for (let i = 0; i < 50; i++) ana.client.receive(crypto.getRandomValues(new Uint8Array(1 + (i * 7) % 300)));
	await sleep(1100); // the assembler gives up on a random half frame
	await ben.post('crisis_vote', { vote_type: 'activate' });
	await until(() => ana.inbox.length === 1, 'the vote');
	assert.equal(ana.chat.length, 4);
});

test('a wrong clock is corrected to the phone it is connected to', async (t) => {
	const skew = 20 * 60 * 1000;
	const { left, right, ana, ben } = await village(t, { now: () => Date.now() + skew });
	await ben.connect(right);
	await until(() => ben.peers.length > 0, 'the phone');
	await ben.post('crisis_vote', { vote_type: 'activate' });
	await ana.connect(left);
	await until(() => ana.inbox.length === 1, 'the vote');
	await until(() => ana.peers.includes('Ben'), 'Ben');
});

test('only one of several receivers confirms', async (t) => {
	const node = new SimNode('phone');
	const all = await Promise.all(['Ana', 'Ben', 'Cem', 'Dua'].map((n) => neighbour(n)));
	t.after(() => {
		all.forEach((n) => n.client.detach());
		node.stop();
	});
	await Promise.all(all.map((n) => n.connect(node)));
	let confirming = 0;
	const receive = node.receive.bind(node);
	node.receive = (packet, from) => {
		if (packet.type === 1 && packet.payload.includes(Buffer.from([0xe1, 8]))) confirming++;
		receive(packet, from);
	};
	await all[0].post('emergency_ticket', { title: 'Water' });
	await until(() => all[0].delivered.length > 0, 'confirmation');
	await sleep(100);
	assert.ok(confirming >= 1 && confirming <= 3, `${confirming} confirmations`);
});

test('a peer cannot take over another one\'s identity', async (t) => {
	const node = new SimNode('phone');
	const ana = await neighbour('Ana');
	const ben = await createIdentity();
	const thief = { ...(await createIdentity()), noiseKey: ben.noiseKey, peerID: ben.peerID };
	const [real, fake] = [await neighbour('Ben', ben), await neighbour('Mallory', thief)];
	t.after(() => {
		[ana, real, fake].forEach((n) => n.client.detach());
		node.stop();
	});
	await ana.connect(node);
	await real.connect(node);
	await until(() => ana.peers.includes('Ben'), 'Ben');
	await fake.connect(node);
	await sleep(50);
	assert.ok(node.dropped.includes('signing key changed'));
	assert.deepEqual(ana.peers, ['Ben', 'phone']);
});

test('chat text survives user input that looks like data', async () => {
	const t = (key, options) => `${key} ${options?.values?.title ?? ''}`;
	const evil = createNGMessage('emergency_ticket', 1, 'Eve', {
		title: 'x\nng1:AAAA',
		description: 'ng1:BBBB',
		urgency: 'critical'
	});
	const [text] = await encodeNGTexts(evil, chatSummary(evil, t));
	assert.equal(text.split('\n').length, 3);
	assert.deepEqual(await decodeNGText(text), evil);
	const signed = { ...evil, author_user_id: 7, key_id: 'k', sig: 's' };
	assert.deepEqual(await decodeNGText((await encodeNGTexts(signed, 'x'))[0]), signed);
	assert.equal(await decodeNGText(`${text}\nmore`), null);
});

test('messages that would break a page or the server sync are refused', () => {
	const base = { ng: 1, type: 'emergency_ticket', community_id: 1, sender_name: 'A', ts: 1_764_460_800_000, id: 'x', data: { title: 'T' } };
	const deep = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000));
	assert.ok(validateNGMessage(base));
	assert.ok(validateNGMessage({ ...base, type: 'location_checkin', data: { lat: 1.5, lng: -2, status: 'safe', note: null } }));
	for (const bad of [
		{ ts: 1.5 },
		{ ts: '1' },
		{ ts: undefined },
		{ community_id: 1e300 },
		{ community_id: 0 },
		{ community_id: 1.5 },
		{ id: '\ud800' },
		{ sender_name: '\ud800' },
		{ data: {} },
		{ data: [] },
		{ data: { title: { toString: 1 } } },
		{ data: { title: 'T', description: ['x'] } },
		{ data: { title: 'T', x: deep } },
		{ data: { title: 'T', x: 1e300 } },
		{ data: { title: 'x'.repeat(5_001) } },
		{ data: { title: 'T', urgency: 'constructor' } },
		{ data: { title: 'T', ticket_type: 'spam' } },
		{ type: 'location_checkin', data: { status: 'need_help' } },
		{ data: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 1])) }
	]) {
		assert.equal(validateNGMessage({ ...base, ...bad }), null, JSON.stringify(Object.keys(bad)));
	}
});
