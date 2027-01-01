const first = 6000;
const longest = 300_000;

/**
 * 按会话或主题记录失败后的重试时间，一项失败不影响其他项。
 * generation 是所有者更改设置的次数。它变化后原等待时间作废，立即重试。
 */
export class Backoff {
	readonly #entries = new Map<string, { after: number; wait: number; generation: number }>();
	#current(key: string, generation: number) {
		const entry = this.#entries.get(key);
		return entry?.generation === generation ? entry : undefined;
	}
	waiting(key: string, generation: number, now = Date.now()): boolean {
		return (this.#current(key, generation)?.after ?? 0) > now;
	}
	failed(key: string, generation: number, now = Date.now()) {
		const wait = Math.min(longest, (this.#current(key, generation)?.wait ?? first / 2) * 2);
		this.#entries.set(key, { after: now + wait, wait, generation });
	}
	clear(key: string) {
		this.#entries.delete(key);
	}
}
