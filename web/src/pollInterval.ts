import {browserMs, resolvePace, type BrowserKey, type Level, type PaceSnapshot} from './pollPace.ts'

export const TRANSFER_BUSY_MS = 2_000

export function transferInterval(jobs: readonly {state: string}[] | null | undefined, idle: number, starting = false): number {
	return starting || (jobs ?? []).some((job) => job.state === 'queued' || job.state === 'running') ? TRANSFER_BUSY_MS : idle
}

export function scopeLevel(snap: PaceSnapshot, scope: 'server' | 'list' | string): Level {
	return scope === 'list' ? snap.listLevel : resolvePace(snap.level, snap.overrides[scope] ?? null)
}

export function pacedInterval(snap: PaceSnapshot | null | undefined, scope: 'server' | 'list' | string, key: BrowserKey, normal: number): number {
	if (!snap) return normal
	const level = scopeLevel(snap, scope)
	return level === 'normal' ? normal : Math.max(normal, browserMs(snap, level, key))
}
