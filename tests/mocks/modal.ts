import { vi } from 'vitest';

/** 默认确认；用例中通过 `confirmOperation.mockResolvedValueOnce(false)` 改写 */
export const confirmOperation = vi.fn(() => Promise.resolve(true));

export const requestMasterPassword = vi.fn<(...args: unknown[]) => Promise<{ password: string; confirmation: string; oldPassword: string } | null>>(() => Promise.resolve(null));

export const previewBatch = vi.fn(async (_app: unknown, text: string): Promise<'start' | 'preview' | 'cancel'> => await confirmOperation() ? 'start' as const : 'cancel' as const);
export const showBatchReport = vi.fn();
export const requestOrphanCheck = vi.fn(async (_app: unknown, _summary: string) => false);
export const showLinkCheckReport = vi.fn();
export class BatchProgressModal {
	constructor(_app: unknown, public readonly cancel: () => void) { }
	open = vi.fn(); finish = vi.fn(); update = vi.fn();
}
