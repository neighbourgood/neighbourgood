/**
 * Writes frames to the BLE link strictly one after another. Web Bluetooth
 * rejects a write that starts while another is running, so announces and
 * tickets sent at the same moment used to knock each other out.
 */

/** Pause between frames, so the node can relay a burst of fragments (native nodes use 30 ms). */
export const FRAME_GAP_MS = 30;

export class FrameQueue {
	private tail: Promise<unknown> = Promise.resolve();
	private generation = 0;
	private readonly write: (frame: Uint8Array) => Promise<void>;
	private readonly gapMs: number;

	constructor(write: (frame: Uint8Array) => Promise<void>, gapMs: number = FRAME_GAP_MS) {
		this.write = write;
		this.gapMs = gapMs;
	}

	/** Resolves once every frame was written; rejects on the first failed write. */
	send(frames: Uint8Array[]): Promise<void> {
		const generation = this.generation;
		const run = this.tail.then(async () => {
			for (const frame of frames) {
				if (generation !== this.generation) throw new Error('Mesh link closed');
				await this.write(frame);
				await new Promise((resolve) => setTimeout(resolve, this.gapMs));
			}
		});
		this.tail = run.catch(() => {});
		return run;
	}

	/** Fail everything still waiting (the link went down). */
	clear(): void {
		this.generation++;
	}
}
