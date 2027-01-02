import {AsyncLocalStorage} from 'node:async_hooks'
import {isDeepStrictEqual} from 'node:util'

import {readingFor} from './evaluate.mjs'
import {privateField} from './ledger.mjs'

export const GATED_PROCEDURES = [
	'machines.create',
	'machines.start',
	'machines.resume',
	'machines.clone',
	'machines.importDiskImage',
	'machines.addDisk',
	'machines.resizeDisk',
	'machines.backup',
	'machines.restoreBackup',
	'machines.restoreOrphaned',
	'machines.move',
	'machines.exchange',
	'containers.create',
	'containers.start',
	'containers.clone',
	'containers.setResources',
	'containers.backup',
	'containers.restoreBackup',
	'containers.move',
	'apps.install',
	'apps.move',
	'resource.moveSequence',
]

const POLL_MS = 1000
const LOST = 'The server restarted before this request could run, and its private details were not kept. Ask again.'

class Queued extends Error {
	constructor({jobId, reasons}) {
		super(reasons?.[0] ?? 'This request is queued.')
		this.answer = {queued: true, jobId, reasons: reasons ?? []}
	}
}

const copyOf = (input) => JSON.parse(JSON.stringify(input ?? {}))

function leaves(value, out = []) {
	if (value && typeof value === 'object') for (const item of Object.values(value)) leaves(item, out)
	else if ((typeof value === 'string' || typeof value === 'number') && String(value).length) out.push(String(value))
	return out
}

function privateValues(value, out = []) {
	if (Array.isArray(value)) for (const item of value) privateValues(item, out)
	else if (value && typeof value === 'object') {
		for (const [key, item] of Object.entries(value)) {
			if (privateField(key, item)) leaves(item, out)
			else privateValues(item, out)
		}
	}
	return out
}

function redacted(text, input) {
	let out = String(text ?? '')
	for (const secret of privateValues(input).sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, '…')
	return out
}

export function createRequests({ledger, facts, scratch, reconnectWaitMs = 60_000, slowRetryMs = 5000, slowWaitMs = 10 * 60_000}) {
	const scopes = new AsyncLocalStorage()
	const replays = new AsyncLocalStorage()
	const waiting = new Map()
	const restored = new Set()
	const served = new Map()
	let gate = null
	let authFor = null
	let outside = null
	let deadline = 0
	let timer = null
	let closed = false
	let slow = null
	let slowTimer = null

	async function restore() {
		for (const job of ledger.unfinished().jobs) {
			if (job.state !== 'queued' || !job.resume) continue
			const {procedure, input, userId, resumable} = job.resume
			if (resumable === false || typeof procedure !== 'string' || typeof userId !== 'string') {
				await ledger.release(job.id, LOST)
				continue
			}
			waiting.set(job.id, {procedure, input, userId})
			restored.add(job.id)
		}
	}

	function current() {
		const scope = scopes.getStore()
		return scope?.open && !closed ? scope.request : null
	}

	function duplicate(request) {
		for (const [id, other] of waiting) {
			if (isDeepStrictEqual(other, request) && ledger.job(id)?.state === 'queued') return id
		}
		return null
	}

	function repeated() {
		const request = current()
		return request ? duplicate(request) : null
	}

	function queueing(request) {
		return {
			resume: request,
			duplicate: () => duplicate(request),
			onQueue: (id) => waiting.set(id, request),
		}
	}

	function queued(result) {
		return new Queued(result)
	}

	function forget(id) {
		waiting.delete(id)
		restored.delete(id)
	}

	function hosts(id) {
		const input = waiting.get(id)?.input ?? {}
		return [input.hostId, input.toHostId].filter((host) => typeof host === 'string' && /^[0-9a-f]{12}$/.test(host))
	}

	function connected(job, snap) {
		const {machines} = snap ?? facts.snapshot()
		const place = scratch.get()
		const joined = (id) => (id === 'scratch' ? place.kind === 'joined' : Boolean(id) && id !== 'server')
		const steps = (job.steps ?? []).filter((step) => joined(step?.machineId))
		return steps.every((step) => {
			const row = machines[step.machineId]
			return row?.state === 'current' && (step.claims ?? []).every((claim) => readingFor(row, claim))
		}) && hosts(job.id).every((id) => machines[id]?.state === 'current')
	}

	function drainSoon() {
		return gate.drain().catch((error) => console.error('[omarchyd] resource queue', error?.message ?? error))
	}

	const serving = () => Boolean(outside) && !closed

	function defers(job, snap) {
		if (!serving()) return true
		if (!restored.has(job.id)) return false
		const left = deadline - Date.now()
		if (left <= 0 || connected(job, snap)) return false
		if (!timer) {
			timer = setTimeout(() => {
				timer = null
				if (!closed) void outside(drainSoon)
			}, Math.min(left, POLL_MS, Math.max(10, reconnectWaitMs / 20)))
			timer.unref?.()
		}
		return true
	}

	function waitsOut(id) {
		if (closed) return true
		const now = Date.now()
		if (slow?.id !== id) slow = {id, since: now, delay: slowRetryMs}
		const left = slow.since + slowWaitMs - now
		if (left <= 0) return false
		if (!slowTimer) {
			slowTimer = setTimeout(() => {
				slowTimer = null
				if (!closed) void (outside ?? ((run) => run()))(drainSoon)
			}, Math.min(left, slow.delay))
			slowTimer.unref?.()
			slow.delay = Math.min(slow.delay * 2, Math.max(slowRetryMs, 60_000))
		}
		return true
	}

	async function abandon(id, note) {
		if (ledger.job(id)?.state === 'running') await ledger.release(id, note)
		await drainSoon()
	}

	async function replay(id, request) {
		const turn = {id, pending: true}
		let note = 'This request ended without needing its reserved resources.'
		try {
			const run = served.get(request.procedure)
			const auth = run ? await authFor(request.userId) : null
			if (!run) note = 'This kind of request can no longer be resumed.'
			else if (!auth) note = 'The account that made this request is gone.'
			else await replays.run(turn, () => run(copyOf(request.input), {auth}))
		} catch (error) {
			note = redacted(error?.message ?? error, request.input) || 'This request failed before it started.'
		}
		if (!turn.pending) return
		turn.pending = false
		await abandon(id, note)
	}

	function start(id) {
		const request = waiting.get(id)
		forget(id)
		outside(() => {
			replay(id, request).catch((error) => console.error('[omarchyd] resource replay', error?.message ?? error))
		})
	}

	function pending() {
		const turn = replays.getStore()
		return turn?.pending ? turn : null
	}

	function wrap(procedure, run) {
		return async (input, ctx) => {
			const userId = ctx?.auth?.userId
			if (!ctx?.req || !userId || scopes.getStore()?.open || replays.getStore()) return run(input, ctx)
			const scope = {open: true, request: {procedure, input: copyOf(input), userId}}
			try {
				return await scopes.run(scope, () => run(input, ctx))
			} catch (error) {
				if (error instanceof Queued) return error.answer
				throw error
			} finally {
				scope.open = false
			}
		}
	}

	function serve(procedures, lookup) {
		authFor = lookup
		outside = AsyncLocalStorage.snapshot()
		deadline = Date.now() + reconnectWaitMs
		for (const name of GATED_PROCEDURES) {
			const p = procedures[name]
			if (!p) continue
			served.set(name, p.run)
			procedures[name] = {...p, run: wrap(name, p.run)}
		}
		return drainSoon()
	}

	function close() {
		closed = true
		clearTimeout(timer)
		timer = null
		clearTimeout(slowTimer)
		slowTimer = null
	}

	return {
		restore,
		attach: (next) => {
			gate = next
		},
		current,
		repeated,
		queueing,
		queued,
		has: (id) => waiting.has(id),
		hosts,
		serving,
		forget,
		defers,
		waitsOut,
		start,
		pending,
		serve,
		close,
	}
}
