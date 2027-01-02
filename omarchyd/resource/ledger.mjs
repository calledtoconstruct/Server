import {randomBytes} from 'node:crypto'

import {readJsonState, writeAtomic} from '../atomic.mjs'
import {holdsQueue} from './evaluate.mjs'

const SECRET = /pass|secret|token|key|credential/i
const HISTORY = 50
const NOTE_LENGTH = 400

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

function fromDisk(row) {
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

	async function load() {
		const read = await readJsonState(file, {label: 'resource ledger'})
		if (read.status === 'ok' && read.value && typeof read.value === 'object') {
			state = {
				promises: Array.isArray(read.value.promises) ? read.value.promises : [],
				jobs: pruned(Array.isArray(read.value.jobs) ? read.value.jobs.map(fromDisk) : []),
			}
			saved = serialize()
			writing = Promise.resolve()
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

	async function recordApprove(proposal, factsRevision, {manual = false} = {}) {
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
		for (const claim of steps[0]?.claims ?? []) {
			state.promises.push({jobId: id, machineId: steps[0].machineId, resource: claim.resource, amount: claim.amount})
		}
		await save()
		return structuredClone(row)
	}

	async function recordQueue(proposal, factsRevision, {manual = false} = {}) {
		const steps = stepsOf(proposal)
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
		}
		state.jobs.push(row)
		await save()
		return structuredClone(row)
	}

	async function settle(id, outcome) {
		const row = job(id)
		if (!row) return null
		if (!finished(row)) state.jobs = [...state.jobs.filter((other) => other !== row), row]
		row.state = outcome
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

	function release(id) {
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

	async function advanceStep(id) {
		const row = job(id)
		if (!row) return null
		state.promises = state.promises.filter((promise) => promise.jobId !== id)
		row.stepIndex = (Number(row.stepIndex) || 0) + 1
		row.state = 'running'
		const step = row.steps?.[row.stepIndex]
		for (const claim of step?.claims ?? []) {
			state.promises.push({jobId: id, machineId: step.machineId, resource: claim.resource, amount: claim.amount})
		}
		await save()
		return structuredClone(row)
	}

	async function markRunning(id) {
		const row = job(id)
		if (!row) return null
		row.state = 'running'
		const step = row.steps?.[row.stepIndex] ?? row.steps?.[0]
		for (const claim of step?.claims ?? []) {
			state.promises.push({jobId: id, machineId: step.machineId, resource: claim.resource, amount: claim.amount})
		}
		await save()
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
