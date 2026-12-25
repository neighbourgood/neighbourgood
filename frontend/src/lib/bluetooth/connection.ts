/**
 * Web Bluetooth link to one nearby BitChat node.
 *
 * The phone running BitChat does the mesh routing; this only carries frames
 * to and from its GATT characteristic. Frame contents are in bitchat.ts.
 */

import { BITCHAT_CHARACTERISTIC_UUID, BITCHAT_SERVICE_UUID } from './bitchat';

/** Android can take very long to give up on a device that went out of range. */
const CONNECT_TIMEOUT_MS = 20_000;
/** A write that takes this long will never finish: the link is dead. */
const WRITE_TIMEOUT_MS = 10_000;

export interface MeshLink {
	name: string | null;
	/** Write one frame. Never call this while another write is running (see FrameQueue). */
	write: (frame: Uint8Array) => Promise<void>;
	/** Close the link without calling onClose. */
	close: () => void;
}

export interface LinkHandlers {
	onData: (chunk: Uint8Array) => void;
	/** The link dropped by itself. */
	onClose: () => void;
}

/** Check if Web Bluetooth is available in this browser. */
export function isBluetoothSupported(): boolean {
	return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
}

/** Let the user pick a nearby phone running BitChat. */
export function requestNode(): Promise<BluetoothDevice> {
	return navigator.bluetooth.requestDevice({ filters: [{ services: [BITCHAT_SERVICE_UUID] }] });
}

function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			onTimeout();
			reject(new DOMException('Bluetooth operation timed out', 'TimeoutError'));
		}, ms);
		work.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/** Connect to a node (also to one picked earlier) and start receiving. */
export async function openLink(device: BluetoothDevice, handlers: LinkHandlers): Promise<MeshLink> {
	const gatt = device.gatt;
	if (!gatt) throw new DOMException('Device has no GATT server', 'NetworkError');
	let characteristic: BluetoothRemoteGATTCharacteristic | null = null;
	let open = false;

	const handleData = (event: Event) => {
		const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
		if (value) handlers.onData(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
	};
	const release = () => {
		open = false;
		device.removeEventListener('gattserverdisconnected', handleDisconnect);
		characteristic?.removeEventListener('characteristicvaluechanged', handleData);
	};
	const handleDisconnect = () => {
		const wasOpen = open;
		release();
		if (wasOpen) handlers.onClose();
	};
	device.addEventListener('gattserverdisconnected', handleDisconnect);

	const connect = async () => {
		const server = await gatt.connect();
		const service = await server.getPrimaryService(BITCHAT_SERVICE_UUID);
		characteristic = await service.getCharacteristic(BITCHAT_CHARACTERISTIC_UUID);
		// Listen first: the node announces itself as soon as notifications are on
		characteristic.addEventListener('characteristicvaluechanged', handleData);
		await characteristic.startNotifications();
		return characteristic;
	};

	let target: BluetoothRemoteGATTCharacteristic;
	try {
		target = await withTimeout(connect(), CONNECT_TIMEOUT_MS, () => gatt.disconnect());
	} catch (err) {
		release();
		gatt.disconnect();
		throw err;
	}
	open = true;

	return {
		name: device.name ?? null,
		write: (frame) => {
			// With a response the node confirms each frame, so a full buffer cannot lose any
			const write = target.properties.write
				? target.writeValueWithResponse(frame as BufferSource)
				: target.writeValueWithoutResponse(frame as BufferSource);
			return withTimeout(write, WRITE_TIMEOUT_MS, () => gatt.disconnect());
		},
		close: () => {
			release();
			gatt.disconnect();
		}
	};
}
