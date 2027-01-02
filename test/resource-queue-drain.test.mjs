import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'

const buffers = {disk: {fixed: 100}, memory: {fixed: 50}}

function facts(freeDisk) {
	return {
		revision: 2,
		machines: {
			server: {
				id: 'server',
				state: 'current',
				resources: {
					disk: {capacity: 2000, free: freeDisk},
					memory: {capacity: 1000, free: 800},
				},
			},
		},
	}
}

function proposal(amount) {
	return {
		operation: 'vm.create',
		machineId: 'server',
		claims: [{resource: 'disk', amount}],
		releases: [],
	}
}

test('drain releases a queued job that no longer fits and starts the next one', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-drain-'))
	const ledger = createLedger({file: join(root, 'ledger.json')})
	await ledger.load()
	let free = 1000
	const commit = createCommit({
		ledger,
		facts: () => facts(free),
		buffers: () => buffers,
	})
	const gate = createGate({
		facts: {scan: async () => {}, scanAll: async () => {}, snapshot: () => facts(free)},
		ledger,
		commit,
		evaluateOnly: (next, ledgerSnap) => evaluate(next, facts(free), ledgerSnap ?? ledger.snapshot(), buffers),
	})
	try {
		const first = await gate.hold(proposal(100))
		const stale = gate.hold(proposal(700))
		const next = gate.hold(proposal(50))
		const queued = () => ledger.snapshot().jobs.filter((job) => job.state === 'queued').length
		const started = Date.now()
		while (queued() < 2 && Date.now() - started < 1000) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		assert.equal(queued(), 2)
		free = 200
		const staleResult = stale.then(() => 'started', (error) => error)
		const nextResult = next.then((id) => id, (error) => error)
		await gate.finish(first)
		assert.equal((await staleResult) instanceof Error, true)
		const nextId = await Promise.race([
			nextResult,
			new Promise((_, reject) => setTimeout(() => reject(new Error('next job stayed blocked')), 200)),
		])
		assert.equal(nextId instanceof Error, false)
		assert.equal(ledger.snapshot().jobs.find((job) => job.id !== first && job.id !== nextId)?.state, 'released')
		assert.equal(ledger.job(nextId).state, 'running')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

async function gated(t, {scanAll = async () => {}, read = async () => {}} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-drain-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const ledger = createLedger({file: join(root, 'ledger.json')})
	await ledger.load()
	const commit = createCommit({
		ledger,
		facts: async () => {
			await read()
			return facts(1000)
		},
		buffers: () => buffers,
	})
	const gate = createGate({
		facts: {scan: async () => {}, scanAll, snapshot: () => facts(1000)},
		ledger,
		commit,
		evaluateOnly: (next, ledgerSnap) => evaluate(next, facts(1000), ledgerSnap ?? ledger.snapshot(), buffers),
	})
	return {ledger, commit, gate}
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
const count = (ledger, state) => ledger.snapshot().jobs.filter((job) => job.state === state).length

async function until(check) {
	const end = Date.now() + 2000
	while (!check()) {
		if (Date.now() > end) throw new Error('timed out')
		await tick(5)
	}
}

function latch() {
	let open
	const closed = new Promise((resolve) => {
		open = resolve
	})
	return {closed, open}
}

test('a commit that arrives while drain is checking waits and queues', async (t) => {
	const hold = latch()
	let scanning = false
	let reads = 0
	const {ledger, commit, gate} = await gated(t, {
		scanAll: async () => {
			scanning = true
			await hold.closed
		},
		read: async () => {
			reads += 1
		},
	})
	const first = await gate.hold(proposal(100))
	const second = gate.hold(proposal(100))
	await until(() => count(ledger, 'queued') === 1)
	await tick()
	const finishing = gate.finish(first)
	await until(() => scanning)
	const before = reads
	const third = commit(proposal(100))
	await tick()
	assert.equal(reads, before)
	hold.open()
	await finishing
	assert.equal((await third).verdict, 'queue')
	assert.equal(ledger.job(await second).state, 'running')
	assert.equal(count(ledger, 'running'), 1)
})

test('a drain that arrives while a commit is checking waits for it', async (t) => {
	const hold = latch()
	let paused = false
	let scans = 0
	const {ledger, commit, gate} = await gated(t, {
		scanAll: async () => {
			scans += 1
		},
		read: async () => {
			if (paused) await hold.closed
		},
	})
	const first = await gate.hold(proposal(100))
	const second = gate.hold(proposal(100))
	await until(() => count(ledger, 'queued') === 1)
	await tick()
	paused = true
	const third = commit(proposal(100))
	await tick()
	const finishing = gate.finish(first)
	await tick()
	assert.equal(scans, 0)
	hold.open()
	assert.equal((await third).verdict, 'queue')
	await finishing
	assert.equal(ledger.job(await second).state, 'running')
	assert.equal(count(ledger, 'running'), 1)
})

test('two drains at once start the next job once', async (t) => {
	const {ledger, gate} = await gated(t, {scanAll: () => tick(10)})
	const first = await gate.hold(proposal(100))
	const second = gate.hold(proposal(100))
	await until(() => count(ledger, 'queued') === 1)
	await tick()
	await ledger.confirm(first)
	await Promise.all([gate.drain(), gate.drain()])
	const id = await second
	assert.equal(ledger.job(id).state, 'running')
	assert.equal(ledger.snapshot().promises.length, 1)
})

test('a job queued just before a waiting drain still starts', async (t) => {
	const {ledger, gate} = await gated(t)
	const first = await gate.hold(proposal(100))
	const recordQueue = ledger.recordQueue
	let draining
	ledger.recordQueue = async (...args) => {
		const job = await recordQueue(...args)
		await ledger.confirm(first)
		draining = gate.drain()
		return job
	}
	const id = await Promise.race([gate.hold(proposal(100)), tick(500).then(() => 'hung')])
	await draining
	assert.notEqual(id, 'hung')
	assert.equal(ledger.job(id).state, 'running')
})

test('drain works when commit has no lock', async (t) => {
	const {ledger} = await gated(t)
	const gate = createGate({
		facts: {scan: async () => {}, scanAll: async () => {}},
		ledger,
		commit: async () => ({verdict: 'approve', jobId: 'x'}),
		evaluateOnly: (next, ledgerSnap) => evaluate(next, facts(1000), ledgerSnap ?? ledger.snapshot(), buffers),
	})
	const orphan = await ledger.recordQueue(proposal(100), 2)
	await gate.drain()
	assert.equal(ledger.job(orphan.id).state, 'released')
})
