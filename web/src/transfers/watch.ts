import type {QueryClient} from '@tanstack/react-query'

import {TRANSFER_BUSY_MS} from '../pollInterval.ts'

export const TRANSFER_GRACE_MS = 6_000

const STARTERS = new Set([
	'transfers.start',
	'transfers.startDownload',
	'transfers.startFile',
	'transfers.toServer',
	'transfers.begin',
	'transfers.finish',
	'transfers.resume',
	'transfers.cancel',
	'apps.move',
	'apps.moveCancel',
	'backups.runComputer',
	'backups.configure',
	'backups.gdrive.configure',
	'backups.s3.configure',
	...['machines', 'containers'].flatMap((kind) =>
		['move', 'moveCancel', 'backup', 'restoreBackup', 'restoreOrphaned', 'movePreviousBackups', 'fetchBackupCopy', 'retryBackupHash'].map((name) => `${kind}.${name}`),
	),
])

export const startsTransfer = (path: string) => STARTERS.has(path)

export const TRANSFERS_KEY = ['transfers.list']

export function refreshTransfers(client: QueryClient | null, tick: boolean) {
	void client?.invalidateQueries({queryKey: TRANSFERS_KEY}, {cancelRefetch: !tick})
}

export function createTransferWatch(refresh: (tick: boolean) => void, hidden: () => boolean = () => false) {
	let waiting = 0
	let busyUntil = 0
	let timer: ReturnType<typeof setInterval> | undefined
	return {
		starting: () => waiting > 0 || Date.now() < busyUntil,
		begin(path: string) {
			if (!startsTransfer(path)) return () => {}
			waiting++
			timer ??= setInterval(() => {
				if (!hidden()) refresh(true)
			}, TRANSFER_BUSY_MS)
			return () => {
				waiting--
				if (!waiting) {
					clearInterval(timer)
					timer = undefined
				}
				busyUntil = Date.now() + TRANSFER_GRACE_MS
				refresh(false)
			}
		},
	}
}
