// SPDX-License-Identifier: MIT
export const AGAIN_MS = 1000
export const AGAIN_MAX_MS = 60_000
export const again = (wait: number): number => Math.min(wait * 2, AGAIN_MAX_MS)
