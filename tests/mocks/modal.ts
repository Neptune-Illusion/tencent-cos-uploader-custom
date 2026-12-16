import { vi } from 'vitest';

/** 默认确认；用例中通过 `confirmOperation.mockResolvedValueOnce(false)` 改写 */
export const confirmOperation = vi.fn(() => Promise.resolve(true));

export const requestMasterPassword = vi.fn<(...args: unknown[]) => Promise<{ password: string; confirmation: string; oldPassword: string } | null>>(() => Promise.resolve(null));
