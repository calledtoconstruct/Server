import {randomBytes} from 'node:crypto'

import {readJsonState, writeAtomic} from '../atomic.mjs'
import {RpcError} from '../rpc.mjs'
import {holdsQueue, readingFor} from './evaluate.mjs'

const SECRET = /pass|secret|token|key|credential/i
const PRIVATE = /env$|^env|environment|setup|userdata|cloudinit|cloudconfig|config|compose|script$|^script|command|preseed|kickstart|autoinstall|answerfile|runcmd|auth|cert|cookie|bearer|licen[cs]e|private|pwd|^(pin|otp|totp|vars|variables|values|settings|seed|payload|content|contents)$/
const HISTORY = 50
const NOTE_LENGTH = 400
export const MAX_QUEUED = 100
export const MAX_DESCRIPTOR = 256 * 1024
const INHERITED = 'This job was left unfinished by an earlier version and was released.'

function clean(value) {
	if (Array.isArray(value)) return value.map(clean)
	if (!value || typeof value !== 'object') return value
	const out = {}
	for (const [key, item] of Object.entries(value)) {
		if (SECRET.test(key)) continue
		out[key] = clean(item)
	}
	return out
}

function filled(value) {
	if (value == null || value === '' || value === false) return false
	return typeof value !== 'object' || Object.keys(value).length > 0
}

export function privateField(key, value) {
	if (SECRET.test(key)) return true
	return PRIVATE.test(key.toLowerCase().replace(/[^a-z0-9]/g, '')) && filled(value)
}

function hasPrivate(value) {
	if (Array.isArray(value)) return value.some(hasPrivate)
	if (!value || typeof value !== 'object') return false
	return Object.entries(value).some(([key, item]) => privateField(key, item) || hasPrivate(item))
}

const oversized = (value) => Buffer.byteLength(JSON.stringify(value ?? {})) > MAX_DESCRIPTOR

function resumeOf({procedure, input, userId, resumable}) {
	if (resumable === false || hasPrivate(input)) return {procedure, userId, resumable: false}
	return {procedure, input: structuredClone(input ?? {}), userId}
}

function stepsOf(proposal) {
	if (Array.isArray(proposal?.steps) && proposal.steps.length) return clean(proposal.steps)
	return [clean({
		operation: proposal?.operation,
		machineId: proposal?.machineId,
		claims: proposal?.claims ?? [],
		releases: proposal?.releases ?? [],
	})]
}

function shortNote(note) {
	return String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, NOTE_LENGTH)
}

function finished(row) {
	return row.state === 'confirmed' || row.state === 'released'
}

function inherited(stored, row) {
	if (!stored?.proposal || !holdsQueue(row)) return false
	return !(row.steps ?? []).some((step) => step?.machineId === 'scratch')
}

function fromDisk(stored) {
	const row = stored?.resume ? {...stored, resume: resumeOf(stored.resume)} : stored
	if (!row?.proposal) return row
	const {proposal, ...rest} = row
	if (!Array.isArray(rest.steps) || !rest.steps.length) rest.steps = stepsOf(proposal)
	return rest
}

function pruned(jobs) {
	let extra = jobs.filter(finished).length - HISTORY
	if (extra <= 0) return jobs
	return jobs.filter((row) => !finished(row) || extra-- <= 0)
}

export function createLedger({file}) {
	let state = {promises: [], jobs: []}
	let saved = null
	let writing = Promise.resolve()

	function serialize() {
		return `${JSON.stringify(state, null, 2)}\n`
	}

	function save() {
		const text = serialize()
		if (text === saved) return writing
		saved = text
		writing = writeAtomic(file, text).catch((error) => {
			saved = null
			throw error
		})
		return writing
	}

	async function saveOrUndo(undo) {
		try {
			await save()
		} catch (error) {
			undo()
			throw error
		}
	}

	async function load() {
		const read = await readJsonState(file, {label: 'resource ledger'})
		if (read.status === 'ok' && read.value && typeof read.value === 'object') {
			const dropped = []
			const jobs = (Array.isArray(read.value.jobs) ? read.value.jobs : []).map(fromDisk).filter((row, index) => {
				if (!inherited(read.value.jobs[index], row)) return true
				dropped.push({...row, state: 'released', note: INHERITED})
				return false
			})
			const gone = new Set(dropped.map((row) => row.id))
			state = {
				promises: (Array.isArray(read.value.promises) ? read.value.promises : []).filter((row) => !gone.has(row?.jobId)),
				jobs: pruned([...jobs, ...dropped]),
			}
			saved = dropped.length ? null : serialize()
			writing = Promise.resolve()
			if (dropped.length) await save()
		}
		return snapshot()
	}

	function snapshot() {
		return structuredClone(state)
	}

	function unfinished() {
		return {promises: [...state.promises], jobs: state.jobs.filter((row) => !finished(row))}
	}

	function job(id) {
		return state.jobs.find((row) => row.id === id) ?? null
	}

	function promise(jobId, step, facts) {
		for (const claim of step?.claims ?? []) {
			const row = {jobId, machineId: step.machineId, resource: claim.resource, amount: claim.amount}
			if (claim.resource === 'disk') {
				const pool = readingFor(facts?.machines?.[step.machineId], claim)?.pool
				if (claim.at) row.at = claim.at
				if (pool) row.pool = pool
			}
			state.promises.push(row)
		}
	}

	async function recordApprove(proposal, factsRevision, {manual = false, facts = null} = {}) {
		const steps = stepsOf(proposal)
		const id = randomBytes(8).toString('hex')
		const row = {
			id,
			steps,
			factsRevision,
			state: 'running',
			stepIndex: 0,
			machineId: steps[0]?.machineId ?? proposal.machineId ?? null,
			...(manual ? {manual: true} : {}),
		}
		state.jobs.push(row)
		promise(id, steps[0], facts)
		await saveOrUndo(() => forget(row))
		return structuredClone(row)
	}

	function forget(row) {
		state.jobs = state.jobs.filter((other) => other !== row)
		state.promises = state.promises.filter((promise) => promise.jobId !== row.id)
	}

	async function recordQueue(proposal, factsRevision, {manual = false, resume = null} = {}) {
		const steps = stepsOf(proposal)
		if (state.jobs.filter((row) => row.state === 'queued').length >= MAX_QUEUED) {
			throw new RpcError('PRECONDITION_FAILED', `${MAX_QUEUED} requests are already waiting. Try again after some of them finish.`)
		}
		if (oversized(steps) || (resume && oversized(resume.input))) {
			throw new RpcError('PRECONDITION_FAILED', 'This request is too large to wait in the queue. Try again when the work ahead of it finishes.')
		}
		const order = state.jobs.reduce((max, row) => Math.max(max, Number(row.queueOrder) || 0), 0) + 1
		const row = {
			id: randomBytes(8).toString('hex'),
			steps,
			factsRevision,
			state: 'queued',
			stepIndex: 0,
			queueOrder: order,
			machineId: steps[0]?.machineId ?? proposal.machineId ?? null,
			...(manual ? {manual: true} : {}),
			...(resume ? {resume: resumeOf(resume)} : {}),
		}
		state.jobs.push(row)
		await saveOrUndo(() => forget(row))
		return structuredClone(row)
	}

	async function settle(id, outcome) {
		const row = job(id)
		if (!row) return null
		if (!finished(row)) state.jobs = [...state.jobs.filter((other) => other !== row), row]
		row.state = outcome
		delete row.resume
		state.jobs = pruned(state.jobs)
		state.promises = state.promises.filter((promise) => promise.jobId !== id)
		await save()
		return structuredClone(row)
	}

	async function confirm(id) {
		const row = job(id)
		if (row?.state === 'unresolved' || row?.state === 'released') {
			await save()
			return structuredClone(row)
		}
		return settle(id, 'confirmed')
	}

	function release(id, note) {
		const row = job(id)
		const text = shortNote(note)
		if (row && text) row.note = text
		return settle(id, 'released')
	}

	async function markUnresolved(id, note) {
		const row = job(id)
		if (!row) return null
		if (holdsQueue(row)) {
			row.state = 'unresolved'
			const text = shortNote(note)
			if (text) row.note = text
		}
		await save()
		return structuredClone(row)
	}

	async function advanceStep(id, {facts = null, count = 1} = {}) {
		const row = job(id)
		if (!row) return null
		state.promises = state.promises.filter((promise) => promise.jobId !== id)
		row.stepIndex = (Number(row.stepIndex) || 0) + count
		row.state = 'running'
		promise(id, row.steps?.[row.stepIndex], facts)
		await save()
		return structuredClone(row)
	}

	async function markRunning(id, {facts = null} = {}) {
		const row = job(id)
		if (!row) return null
		const {state: before, resume} = row
		const earlier = new Set(state.promises)
		row.state = 'running'
		delete row.resume
		promise(id, row.steps?.[row.stepIndex] ?? row.steps?.[0], facts)
		await saveOrUndo(() => {
			if (row.state !== 'running') return
			row.state = before
			if (resume) row.resume = resume
			state.promises = state.promises.filter((promise) => promise.jobId !== id || earlier.has(promise))
		})
		return structuredClone(row)
	}

	function running() {
		return state.jobs.find(holdsQueue) ?? null
	}

	function nextQueued() {
		return state.jobs.filter((row) => row.state === 'queued').sort((a, b) => a.queueOrder - b.queueOrder)[0] ?? null
	}

	return {load, snapshot, unfinished, recordApprove, recordQueue, confirm, release, markUnresolved, markRunning, advanceStep, running, nextQueued, job}
}
