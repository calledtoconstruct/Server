import {errorText} from '../queryNotice.ts'

export function backupListView(q: {isLoading: boolean; error: unknown; data: {length: number} | undefined}): {loading: boolean; error: string | null; showEmpty: boolean} {
	const rows = q.data?.length ?? 0
	if (q.error && rows === 0 && !q.isLoading) return {loading: false, error: errorText(q.error), showEmpty: false}
	return {loading: q.isLoading && rows === 0, error: null, showEmpty: !q.isLoading && !q.error && q.data?.length === 0}
}


type BackupTask = {id: string; type: string; status: string}

export function backupEnded(before: readonly BackupTask[], after: readonly BackupTask[]): boolean {
	const ids = (tasks: readonly BackupTask[], running: boolean) =>
		new Set(tasks.filter((t) => t.type === 'backup' && (t.status === 'running') === running).map((t) => t.id))
	const running = ids(after, true)
	const ended = ids(before, false)
	return [...ids(before, true)].some((id) => !running.has(id)) || [...ids(after, false)].some((id) => !ended.has(id))
}
