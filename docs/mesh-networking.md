# Offline mesh networking (BLE)

When the internet goes down, NeighbourGood keeps working. In Red Sky mode the web app can connect over Bluetooth Low Energy (BLE) to a nearby phone running the free [BitChat](https://github.com/permissionlesstech/bitchat) app and send emergency tickets, pings and crisis votes through the mesh, without any internet connection. The BitChat app needs no changes.

> **Status:** the packet format is checked against BitChat's official test vectors, and the web client runs against a simulated BitChat phone in the test suite. It has not been tested with real phones yet; reports are welcome.

## How it works

```
┌──────────────────────────────────────────────────────────────────────┐
│                         INTERNET DOWN                                │
└──────────────────────────────────────────────────────────────────────┘

  ┌─────────────────────────┐        ┌────────────────────────────────┐
  │   NeighbourGood         │        │   NeighbourGood                │
  │   Web App (Chrome)      │        │   Web App (Chrome)             │
  │                         │        │                                │
  │  [Connect to Mesh] btn  │        │  Receives mesh tickets         │
  │  Status: ● Connected    │        │  with "via BLE mesh" badge     │
  └──────────┬──────────────┘        └──────────────┬─────────────────┘
             │ Web Bluetooth (1 GATT connection)     │ Web Bluetooth
             │                                       │
  ┌──────────▼──────────────┐        ┌──────────────▼─────────────────┐
  │  BitChat Native Node    │        │  BitChat Native Node           │
  │  (iOS / Android)        │        │  (iOS / Android)               │
  │                         │        │                                │
  │  Acts as BLE relay      ◄────────►  Acts as BLE relay             │
  │  Handles mesh routing   │  BLE   │  Handles mesh routing          │
  │  Multi-hop, up to 7 hops│  Mesh  │  Store-and-forward             │
  └──────────┬──────────────┘        └──────────────┬─────────────────┘
             │                                       │
             └──────────────────┬────────────────────┘
                                │
             ┌──────────────────▼────────────────────┐
             │  More BitChat nodes in the            │
             │  neighbourhood — no limit on count    │
             │  or distance (up to 7 hops / ~700m)   │
             └───────────────────────────────────────┘

  ┌──────────────────────────────────────────────────────────────────┐
  │                    INTERNET RETURNS                              │
  │                                                                  │
  │  NeighbourGood shows "Sync N messages" button                    │
  │  POST /mesh/sync  →  server deduplicates by message UUID         │
  │  Emergency tickets and votes appear on the server                │
  └──────────────────────────────────────────────────────────────────┘
```

## Message flow

The web app takes part in BitChat's public chat like any other BitChat user. A ticket becomes a chat message with a readable text for neighbours who only have the BitChat app, and a data line for other NeighbourGood users:

```
[NeighbourGood] Request (Critical): Need drinking water
North block, 12 people
ng1:q1ZKzMlRslJQKi1OLVLSUTIFsYpSC0tTi0uUrJQM9JRSUoFMQ6…
```

The data line is a compressed JSON array: type, community, sender name, time, message ID, content and the author's signature. Other NeighbourGood web apps read it and show the ticket with a "mesh" label. Ordinary BitChat chat isn't shown in NeighbourGood.

**Long tickets** (over about 1,000 characters) go out as two chat messages, the readable text first and then the data line. BitChat on Android hides messages from anyone who sends more than 1,200 characters a minute, so somebody reading along there may only see the first one. NeighbourGood users get both.

**Everything sent over the mesh is public.** Anyone within reach of the mesh can read it, including the sender's name, and BitChat users who bridge the mesh to the internet can carry it further. Don't put anything in a ticket that shouldn't be read by strangers nearby.

**Catching up.** BitChat phones keep public messages for 6 hours. After connecting, and every 30 seconds from then on, the web app asks the phone for messages it doesn't have yet. Someone who joins later or was out of range still gets them.

**No connection yet, or lost.** The web app tries to reconnect for about five minutes. Tickets and votes written without a connection to a phone are kept, sent as soon as there is one, and uploaded to the server when the internet is back.

**Delivery confirmation.** Your own tickets show "Not confirmed yet" until another NeighbourGood user nearby has received them, then "Delivered". Someone reading along in the BitChat app doesn't count.

**Signatures.** Each browser creates an ECDSA P-256 key pair (the private key never leaves the device) and registers the public key with the server while online. On sync the server verifies the signature, so a ticket carried by a neighbour is credited to its real author. Unsigned messages are still accepted but stored as relayed by whoever synced them and labelled "original sender unverified"; votes and check-ins on behalf of someone else need the author's signature. The signing format is specified in `backend/app/services/mesh_signing.py`. While offline, names on mesh messages can't be checked: anybody can send a message under any name.

**Replay protection.** Messages older than `NG_MESH_MAX_MESSAGE_AGE_HOURS` (default 72) are refused, signed messages are deduplicated per author, and crisis mode can never be switched over the mesh (only online, by a community admin or the vote). A ticket keeps the time it was written, not the time somebody uploaded it.

## How to use it

> **Requirements:** Chrome or Edge 137 or newer, on a computer or Android. Firefox, Safari and all browsers on the iPhone have no Web Bluetooth. You also need a phone nearby running the BitChat app ([iPhone](https://apps.apple.com/us/app/bitchat-mesh/id6748219622), [Android](https://github.com/permissionlesstech/bitchat-android)). The site has to be served over HTTPS.

1. **Prepare while you are still online:** turn on mesh in Settings, then open the Mesh page and the Emergency page once. This stores what you need offline and registers your device's signing key; you can see and revoke your devices there.
2. **Open the BitChat app** on the phone and leave it open on the screen. An iPhone in the background is hard to find for a browser.
3. **Open the Emergency page** (or the Mesh page) and click "Connect to mesh". Pick the phone in the list Chrome shows.
4. **Create emergency tickets as usual.** While you are offline the button reads "Broadcast via mesh". Crisis votes on the community page go over the mesh too.
5. **When the internet returns,** NeighbourGood uploads your messages and those you received. The server recognises duplicates, so it doesn't matter how many neighbours sync the same ticket.

## Architecture decisions

| Decision | Rationale |
|----------|-----------|
| Gateway model (1 BLE connection) | Web Bluetooth supports only 1–2 simultaneous connections; native apps do the multi-hop routing |
| BitChat app unmodified | NG data travels in ordinary public chat messages: phones drop packet types they don't know |
| Readable text plus data line | Neighbours without NeighbourGood can still help |
| No relaying by the browser | It has one connection, to a phone that already relays (up to 7 hops) |
| Confirmations inside BitChat's own "I'm here" packets | Phones ignore the extra field, and the chat isn't flooded with receipts |
| Not part of BitChat's private chats | Those need an encrypted session per person; tickets are meant for everyone nearby |
| UUID deduplication on server | Safe to replay mesh sync multiple times; idempotent regardless of network partitions |
| Per-device ECDSA P-256 signatures | Relays can't impersonate authors; WebCrypto supports P-256 in every browser with Web Bluetooth |
| Ticket `client_id` | The same ticket arriving via mesh and via the offline REST queue is stored once |
| Chrome/Edge only | Web Bluetooth standard; Firefox/Safari do not support it as of 2026 |


## Further reading

- Code: `frontend/src/lib/bluetooth/` (`bitchat.ts` packet format, `client.ts` mesh session, `protocol.ts` NG messages) and `frontend/src/lib/stores/mesh.ts`
- Simulated phone for tests: `frontend/tests/support/bitchat-sim.mjs`
- Signing format: `backend/app/services/mesh_signing.py`
- Sync endpoint: `POST /mesh/sync` in [api.md](api.md)
- History of the mesh work: [archive/plan-ble-mesh.md](archive/plan-ble-mesh.md)
