import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {mutate, watchMutations} from '../web/src/api.ts'
import {TRANSFER_BUSY_MS, pacedInterval, transferInterval} from '../web/src/pollInterval.ts'
import {BROWSER_MS} from '../web/src/pollPace.ts'
import {TRANSFER_GRACE_MS, createTransferWatch, startsTransfer} from '../web/src/transfers/watch.ts'

const snap = (level, extra = {}) => ({level, damaged: false, overrides: {}, listLevel: level, browser: BROWSER_MS, ...extra})

test('transfers poll at the busy pace only while one is queued or running', () => {
	assert.equal(TRANSFER_BUSY_MS, 2_000)
	for (const state of ['queued', 'running']) assert.equal(transferInterval([{state: 'done'}, {state}], 8_000), 2_000)
	for (const state of ['paused', 'done', 'cancelled', 'failed']) assert.equal(transferInterval([{state}], 30_000), 30_000)
	assert.equal(transferInterval([], 8_000), 8_000)
	assert.equal(transferInterval(undefined, 8_000), 8_000)
	assert.equal(transferInterval([], 8_000, true), 2_000)
})

test('a paced interval keeps today’s value at normal pace or before the pace is known', () => {
	assert.equal(pacedInterval(undefined, 'server', 'machines', 15_000), 15_000)
	assert.equal(pacedInterval(snap('normal'), 'server', 'machines', 15_000), 15_000)
	assert.equal(pacedInterval(snap('normal'), 'server', 'machines', 1_000), 1_000)
})

test('a paced interval is never faster than the matching interval at low and ultra', () => {
	assert.equal(pacedInterval(snap('low'), 'server', 'machines', 15_000), 30_000)
	assert.equal(pacedInterval(snap('ultra'), 'server', 'machines', 15_000), 120_000)
	assert.equal(pacedInterval(snap('low'), 'server', 'details', 20_000), 20_000)
	assert.equal(pacedInterval(snap('ultra'), 'server', 'charts', 10_000), 60_000)
})

test('a paced interval follows the override for its scope', () => {
	const s = snap('ultra', {overrides: {'4f672b90': {level: 'normal', when: 'fixed'}, server: {level: 'low', when: 'fixed'}}, listLevel: 'normal'})
	assert.equal(pacedInterval(s, '4f672b90', 'machines', 15_000), 15_000)
	assert.equal(pacedInterval(s, 'server', 'machines', 15_000), 30_000)
	assert.equal(pacedInterval(s, 'list', 'machines', 15_000), 15_000)
	assert.equal(pacedInterval(s, 'aaaaaaaa', 'machines', 15_000), 120_000)
})

test('calls that start transfers are recognized', () => {
	for (const path of ['transfers.start', 'transfers.startFile', 'transfers.startDownload', 'transfers.toServer', 'transfers.begin', 'transfers.resume', 'machines.move', 'containers.move', 'apps.move', 'machines.backup', 'containers.restoreBackup', 'machines.movePreviousBackups', 'backups.runComputer'])
		assert.equal(startsTransfer(path), true, path)
	for (const path of ['transfers.progress', 'transfers.dismiss', 'machines.movePreview', 'toasts.add', 'apps.start']) assert.equal(startsTransfer(path), false, path)
})

test('starting a transfer refreshes the list when the call returns and briefly keeps the busy pace', (t) => {
	t.mock.timers.enable({apis: ['setInterval', 'Date']})
	let refreshes = 0
	const watch = createTransferWatch(() => refreshes++)
	assert.equal(watch.starting(), false)
	watch.begin('toasts.add')()
	assert.equal(refreshes, 0)
	assert.equal(watch.starting(), false)

	const end = watch.begin('transfers.startFile')
	assert.equal(refreshes, 0)
	end()
	assert.equal(refreshes, 1)
	assert.equal(watch.starting(), true)
	t.mock.timers.tick(TRANSFER_GRACE_MS)
	assert.equal(watch.starting(), false)
	assert.equal(refreshes, 1)
})

test('a call that runs for the whole transfer keeps refreshing the list while it waits', (t) => {
	t.mock.timers.enable({apis: ['setInterval', 'Date']})
	let refreshes = 0
	const watch = createTransferWatch(() => refreshes++)
	const first = watch.begin('apps.move')
	const second = watch.begin('machines.move')
	t.mock.timers.tick(TRANSFER_BUSY_MS * 2)
	assert.equal(refreshes, 2)
	first()
	t.mock.timers.tick(TRANSFER_GRACE_MS)
	assert.equal(watch.starting(), true)
	second()
	const settled = refreshes
	t.mock.timers.tick(TRANSFER_GRACE_MS * 2)
	assert.equal(refreshes, settled)
	assert.equal(watch.starting(), false)
})

test('mutate tells watchers when a call starts and ends, even on failure', async (t) => {
	const seen = []
	const stop = watchMutations((path) => {
		seen.push(`start ${path}`)
		return () => seen.push(`end ${path}`)
	})
	t.after(stop)
	let ok = true
	t.mock.method(globalThis, 'fetch', async () => (ok ? Response.json({data: 1}) : Response.json({error: {code: 'BAD_REQUEST', message: 'no'}}, {status: 400})))
	assert.equal(await mutate('transfers.start', {}), 1)
	ok = false
	await assert.rejects(mutate('apps.move', {}))
	assert.deepEqual(seen, ['start transfers.start', 'end transfers.start', 'start apps.move', 'end apps.move'])
})

test('the slowed queries use the paced helpers', async () => {
	const read = (p) => readFile(new URL(`../web/src/${p}`, import.meta.url), 'utf8')
	assert.match(await read('screens/Home.tsx'), /useTransferJobs\(\)/)
	assert.doesNotMatch(await read('transfers/TransferJobs.tsx'), /refetchInterval: 2000/)
	assert.match(await read('main.tsx'), /watchTransferStarts\(client\)/)
	for (const p of ['machines/api.ts', 'machines/page/guestBackupCards.tsx', 'machines/page/VmMachinePage.tsx']) {
		const src = await read(p)
		assert.doesNotMatch(src, /'machines\.(node|backups|backupStatus)'.*refetchInterval: 15_000/, p)
		assert.match(src, /usePacedInterval\(/, p)
	}
	const storage = await read('screens/Storage.tsx')
	assert.doesNotMatch(storage, /rpc\('pools'\).*refetchInterval: 10_000/)
	assert.match(storage, /usePacedInterval\(/)
})

test('in-flight ticks wait for a slow list and pause in a hidden tab', async (t) => {
	const {QueryClient, QueryObserver} = await import('@tanstack/react-query')
	const {refreshTransfers} = await import('../web/src/transfers/watch.ts')
	t.mock.timers.enable({apis: ['setInterval', 'Date']})
	const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
	t.after(() => client.clear())
	const pending = []
	const observer = new QueryObserver(client, {queryKey: ['transfers.list'], queryFn: () => new Promise((r) => pending.push(r)), initialData: [], staleTime: Infinity})
	t.after(observer.subscribe(() => {}))
	let hidden = false
	const watch = createTransferWatch((tick) => refreshTransfers(client, tick), () => hidden)
	const end = watch.begin('apps.move')
	t.mock.timers.tick(TRANSFER_BUSY_MS * 3)
	assert.equal(pending.length, 1)
	pending[0]([{state: 'running'}])
	await new Promise((r) => setImmediate(r))
	assert.deepEqual(client.getQueryData(['transfers.list']), [{state: 'running'}])

	hidden = true
	t.mock.timers.tick(TRANSFER_BUSY_MS * 3)
	assert.equal(pending.length, 1)
	hidden = false
	t.mock.timers.tick(TRANSFER_BUSY_MS)
	assert.equal(pending.length, 2)
	end()
	assert.equal(pending.length, 3)
	pending[2]([])
})

test('storage inside a virtual machine follows that machine’s pace', async () => {
	const read = (p) => readFile(new URL(`../web/src/${p}`, import.meta.url), 'utf8')
	assert.match(await read('fleet/GuestLive.tsx'), /<StoragePage [^>]*paceId=\{machine\.id\}/)
	assert.match(await read('screens/Storage.tsx'), /usePacedInterval\(paceId \?\? /)
})

test('the backup list refreshes when a running backup ends', async () => {
	const {backupEnded} = await import('../web/src/machines/backupList.ts')
	const task = (id, status, type = 'backup') => ({id, status, type})
	const old = task('a', 'ok')
	assert.equal(backupEnded([task('b', 'running'), old], [task('b', 'ok'), old]), true)
	assert.equal(backupEnded([task('b', 'running')], [task('b', 'error')]), true)
	assert.equal(backupEnded([task('b', 'running')], []), true)
	assert.equal(backupEnded([old], [task('b', 'ok'), old]), true)
	assert.equal(backupEnded([old], [{...old}]), false)
	assert.equal(backupEnded([old], []), false)
	assert.equal(backupEnded([old], [task('b', 'running'), old]), false)
	assert.equal(backupEnded([task('b', 'running')], [task('b', 'running')]), false)
	assert.equal(backupEnded([], [task('c', 'ok', 'start')]), false)
	const api = await readFile(new URL('../web/src/machines/api.ts', import.meta.url), 'utf8')
	assert.match(api, /backupEnded\([^\n]*invalidateQueries\(\{queryKey: \['machines\.backups', id\]\}\)/)
	for (const p of ['guestBackupCards.tsx', 'VmMachinePage.tsx'])
		assert.match(await readFile(new URL(`../web/src/machines/page/${p}`, import.meta.url), 'utf8'), /useRefreshBackupsWhenDone\(d\.id, d\.tasks\)/, p)
})
