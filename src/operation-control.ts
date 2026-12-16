/** 取消只停止新工作；进入引用的主/备/校验关键链允许收尾。 */
export class CancelToken {
	private readonly controller = new AbortController();
	get cancelled(): boolean { return this.controller.signal.aborted; }
	get signal(): AbortSignal { return this.controller.signal; }
	cancel(): void { this.controller.abort(); }
}
export interface RequestLimiter { run<T>(action: () => Promise<T>): Promise<T> }
export class Semaphore implements RequestLimiter {
	private inFlight = 0;
	private readonly queue: Array<() => void> = [];
	constructor(readonly limit: number) { }
	async run<T>(action: () => Promise<T>): Promise<T> {
		if (this.inFlight >= this.limit) await new Promise<void>(resolve => this.queue.push(resolve));
		else this.inFlight++;
		try { return await action(); }
		finally { const next = this.queue.shift(); if (next) next(); else this.inFlight--; }
	}
}
export function batchConcurrency(value: number): number { return Number.isFinite(value) ? Math.min(8, Math.max(1, Math.trunc(value))) : 3; }
