import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'
import {recoverLedger} from '../omarchyd/resource/recover.mjs'

const buffers = {disk: {fixed: 100}, memory: {fixed: 50}}

function facts(freeDisk = 1000) {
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

function proposal(amount, extra = {}) {
	return {
		operation: 'vm.create',
		machineId: 'server',
		claims: [{resource: 'disk', amount}],
		releases: [],
		password: 'secret-password',
		...extra,
	}
}

async function open() {
	const root = await mkdtemp(join(tmpdir(), 'resource-ledger-'))
	const ledger = createLedger({file: join(root, 'resource-ledger.json')})
	await ledger.load()
	const started = []
	const commit = createCommit({
		ledger,
		facts: () => facts(),
		buffers: () => buffers,
		start: async (job) => {
			started.push(job.id)
		},
	})
	return {root, ledger, commit, started}
}

function queueOn(ledger, read = () => facts()) {
	const commit = createCommit({ledger, facts: read, buffers: () => buffers})
	let recorded
	const watched = async (next, options) => {
		const result = await commit(next, options)
		recorded(result)
		return result
	}
	watched.locked = commit.locked
	const gate = createGate({
		facts: {scan: async () => {}, scanAll: async () => {}},
		ledger,
		commit: watched,
		evaluateOnly: (next, ledgerSnap) => evaluate(next, read(), ledgerSnap ?? ledger.snapshot(), buffers),
	})
	const started = []
	async function hold(amount) {
		const entry = {id: null, error: null}
		const result = new Promise((resolve) => {
			recorded = resolve
		})
		const turn = gate.hold(proposal(amount)).then((id) => {
			entry.id = id
			started.push(id)
		}, (error) => {
			entry.error = error
		})
		const {verdict, jobId} = await result
		entry.jobId = jobId
		if (verdict !== 'queue') await turn
		return entry
	}
	return {gate, hold, started}
}

test('evaluate does not change the ledger', async () => {
	const {root, ledger} = await open()
	try {
		evaluate(proposal(100), facts(), ledger.snapshot(), buffers)
		assert.equal(ledger.snapshot().jobs.length, 0)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('commit writes the promise and the job together', async () => {
	const {root, ledger, commit, started} = await open()
	try {
		const result = await commit(proposal(100))
		assert.equal(result.verdict, 'approve')
		assert.equal(ledger.snapshot().jobs.length, 1)
		assert.equal(ledger.snapshot().promises.length, 1)
		assert.deepEqual(started, [result.jobId])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a queue commit stores the request and starts nothing', async () => {
	const {root, ledger, commit, started} = await open()
	try {
		await commit(proposal(100))
		const queued = await commit(proposal(100))
		assert.equal(queued.verdict, 'queue')
		assert.equal(started.length, 1)
		assert.equal(ledger.snapshot().jobs.filter((job) => job.state === 'queued').length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('secrets are absent from the ledger file', async () => {
	const {root, commit} = await open()
	try {
		await commit(proposal(100, {claims: [{resource: 'disk', amount: 100, token: 'secret-token'}]}))
		await commit({steps: [proposal(50)]})
		const text = await readFile(join(root, 'resource-ledger.json'), 'utf8')
		assert.equal(text.includes('secret-password'), false)
		assert.equal(text.includes('password'), false)
		assert.equal(text.includes('secret-token'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a restart reloads queued requests in order', async () => {
	const {root, commit} = await open()
	try {
		await commit(proposal(100))
		await commit(proposal(50))
		await commit(proposal(40))
		const again = createLedger({file: join(root, 'resource-ledger.json')})
		await again.load()
		const queued = again.snapshot().jobs.filter((job) => job.state === 'queued')
		assert.equal(queued.length, 2)
		assert.equal(queued[0].steps[0].claims[0].amount, 50)
		assert.equal(queued[1].steps[0].claims[0].amount, 40)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('when the running job is confirmed finished, the next queued job starts if approved', async () => {
	const {root, ledger} = await open()
	const {gate, hold, started} = queueOn(ledger)
	try {
		const first = await hold(100)
		await hold(50)
		await gate.finish(first.id)
		assert.equal(started.length, 2)
		assert.equal(ledger.snapshot().jobs.find((job) => job.state === 'running').steps[0].claims[0].amount, 50)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('an unresolved job does not start the next queued job', async () => {
	const {root, ledger} = await open()
	const {gate, hold, started} = queueOn(ledger)
	try {
		const first = await hold(100)
		await hold(50)
		await ledger.markUnresolved(first.id)
		await gate.drain()
		assert.equal(started.length, 1)
		assert.equal(ledger.snapshot().jobs.some((job) => job.state === 'queued'), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('recovery keeps an unfinished job and does not start a second copy', async () => {
	const {root, ledger, commit} = await open()
	try {
		const first = await commit(proposal(100))
		const again = createLedger({file: join(root, 'resource-ledger.json')})
		const looked = []
		await recoverLedger({
			ledger: again,
			lookup: async (jobId) => {
				looked.push(jobId)
				return {found: true}
			},
		})
		assert.deepEqual(looked, [first.jobId])
		assert.equal(again.snapshot().jobs.filter((job) => job.id === first.jobId).length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('recovery marks a missing job unresolved and keeps its promise', async () => {
	const {root, ledger, commit} = await open()
	try {
		const first = await commit(proposal(100))
		await recoverLedger({ledger, lookup: async () => ({found: false})})
		assert.equal(ledger.job(first.jobId).state, 'unresolved')
		assert.equal(ledger.snapshot().promises.length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a queued job that still fits starts after the job ahead finishes', async () => {
	const {root, ledger} = await open()
	const {gate, hold, started} = queueOn(ledger)
	try {
		const first = await hold(100)
		const queued = await hold(800)
		assert.equal(ledger.job(queued.jobId).state, 'queued')
		await gate.finish(first.id)
		assert.equal(started.length, 2)
		assert.equal(ledger.snapshot().jobs.find((job) => job.id === queued.jobId).state, 'running')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a queued job that no longer fits is released so the next job can start', async () => {
	const {root, ledger} = await open()
	let free = 1000
	const {gate, hold, started} = queueOn(ledger, () => facts(free))
	try {
		const first = await hold(100)
		const stale = await hold(700)
		const next = await hold(50)
		assert.equal(ledger.job(stale.jobId).state, 'queued')
		assert.equal(ledger.job(next.jobId).state, 'queued')
		free = 200
		await gate.finish(first.id)
		assert.equal(started.includes(stale.jobId), false)
		assert.match(stale.error.message, /disk is short/)
		assert.equal(ledger.job(stale.jobId).state, 'released')
		assert.equal(started.includes(next.jobId), true)
		assert.equal(ledger.job(next.jobId).state, 'running')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a later step is checked again on current facts before it starts', async () => {
	const root = await mkdtemp(join(tmpdir(), 'resource-ledger-'))
	const ledger = createLedger({file: join(root, 'resource-ledger.json')})
	await ledger.load()
	let free = 1000
	const started = []
	const commit = createCommit({
		ledger,
		facts: () => facts(free),
		buffers: () => buffers,
		start: async (job) => {
			started.push(job.stepIndex)
		},
	})
	try {
		const result = await commit({
			steps: [
				{operation: 'guest.copy', machineId: 'server', claims: [{resource: 'disk', amount: 100}], releases: []},
				{operation: 'guest.write', machineId: 'server', claims: [{resource: 'disk', amount: 100}], releases: []},
			],
		})
		assert.equal(result.verdict, 'approve')
		assert.equal(ledger.snapshot().promises.length, 1)
		assert.equal(ledger.snapshot().promises[0].amount, 100)
		free = 150
		await commit.finishStep(result.jobId)
		const job = ledger.snapshot().jobs.find((row) => row.id === result.jobId)
		assert.notEqual(job.state, 'confirmed')
		assert.equal(job.stepIndex, 0)
		assert.deepEqual(started, [0])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a host that cannot answer leaves the job unresolved and keeps the promise', async () => {
	const {root, commit} = await open()
	try {
		const first = await commit(proposal(100))
		const again = createLedger({file: join(root, 'resource-ledger.json')})
		await recoverLedger({
			ledger: again,
			lookup: async () => ({found: false}),
		})
		const job = again.snapshot().jobs.find((row) => row.id === first.jobId)
		assert.equal(job.state, 'unresolved')
		assert.equal(again.snapshot().promises.length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

async function seeded(t, jobs = [], promises = []) {
	const root = await mkdtemp(join(tmpdir(), 'resource-ledger-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const file = join(root, 'resource-ledger.json')
	await writeFile(file, JSON.stringify({promises, jobs}))
	const ledger = createLedger({file})
	await ledger.load()
	return {file, ledger, stored: async () => JSON.parse(await readFile(file, 'utf8'))}
}

function row(id, state, extra = {}) {
	return {id, state, stepIndex: 0, machineId: 'server', steps: [{operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 10}], releases: []}], ...extra}
}

function history(count) {
	return Array.from({length: count}, (_, index) => row(`old-${index}`, index % 2 ? 'released' : 'confirmed'))
}

const ids = (jobs) => jobs.map((job) => job.id)

test('finishing a job keeps only the 50 most recent finished jobs', async (t) => {
	const open = [row('stuck', 'unresolved'), row('run', 'running'), row('wait', 'queued', {queueOrder: 1}), row('held', 'committed')]
	const {ledger, stored} = await seeded(t, [...open, ...history(50)])
	assert.equal(ledger.snapshot().jobs.length, 54)
	await ledger.confirm('run')
	const expected = ['stuck', 'wait', 'held', ...ids(history(50)).slice(1), 'run']
	assert.deepEqual(ids(ledger.snapshot().jobs), expected)
	assert.deepEqual(ids((await stored()).jobs), expected)
	await ledger.release('wait')
	assert.deepEqual(ids((await stored()).jobs), ['stuck', 'held', ...ids(history(50)).slice(2), 'run', 'wait'])
})

test('loading an oversized ledger trims finished jobs and keeps every unfinished one', async (t) => {
	const open = Array.from({length: 60}, (_, index) => row(`wait-${index}`, index ? 'queued' : 'unresolved', {queueOrder: index + 1}))
	const {ledger} = await seeded(t, [...open, ...history(70)])
	assert.deepEqual(ids(ledger.snapshot().jobs), [...ids(open), ...ids(history(70)).slice(20)])
})

test('steps are stored once on disk', async (t) => {
	const {ledger, stored} = await seeded(t)
	await ledger.recordApprove(proposal(100), 2)
	await ledger.recordQueue({steps: [proposal(50), proposal(40)]}, 2)
	const {jobs} = await stored()
	assert.deepEqual(jobs.map((job) => job.steps.map((step) => step.claims[0].amount)), [[100], [50, 40]])
	for (const job of jobs) assert.equal('proposal' in job, false)
})

test('an older ledger that kept steps only under proposal still loads', async (t) => {
	const step = {operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 70}], releases: []}
	const {ledger, stored} = await seeded(t, [
		{id: 'listed', state: 'queued', stepIndex: 0, queueOrder: 1, machineId: 'server', proposal: {steps: [step]}},
		{id: 'single', state: 'queued', stepIndex: 0, queueOrder: 2, machineId: 'server', proposal: step},
		row('both', 'unresolved', {proposal: {steps: [step]}}),
	])
	assert.deepEqual(ledger.job('listed').steps, [step])
	assert.deepEqual(ledger.job('single').steps, [step])
	assert.deepEqual(ledger.job('both').steps, row('both', 'unresolved').steps)
	await ledger.markRunning('listed')
	const after = await stored()
	assert.deepEqual(after.promises, [{jobId: 'listed', machineId: 'server', resource: 'disk', amount: 70}])
	for (const job of after.jobs) assert.equal('proposal' in job, false)
})

test('a change that alters nothing does not rewrite the ledger', async (t) => {
	const {file, ledger, stored} = await seeded(t, [row('a', 'running'), row('b', 'running'), row('c', 'running')])
	await ledger.confirm('a')
	await ledger.release('b')
	await ledger.markUnresolved('c')
	await writeFile(file, 'untouched')
	assert.equal((await ledger.confirm('a')).state, 'confirmed')
	assert.equal((await ledger.release('b')).state, 'released')
	assert.equal((await ledger.markUnresolved('c')).state, 'unresolved')
	assert.equal(await readFile(file, 'utf8'), 'untouched')
	await ledger.release('c')
	assert.equal((await stored()).jobs.find((job) => job.id === 'c').state, 'released')
})

test('a repeated change waits for the write already under way', async (t) => {
	const {ledger, stored} = await seeded(t, [row('a', 'running')])
	const first = ledger.confirm('a')
	await ledger.confirm('a')
	assert.equal((await stored()).jobs[0].state, 'confirmed')
	await first
})

test('commit judges against unfinished jobs without copying the whole ledger', async (t) => {
	const {ledger} = await seeded(t, [...history(3), row('run', 'running')])
	assert.deepEqual(ids(ledger.unfinished().jobs), ['run'])
	const commit = createCommit({
		ledger: {...ledger, snapshot: () => assert.fail('full ledger copy')},
		facts: () => facts(),
		buffers: () => buffers,
	})
	assert.equal((await commit(proposal(10))).verdict, 'queue')
	await ledger.release('run')
	await ledger.release(ledger.nextQueued().id)
	const started = await commit({steps: [proposal(10), proposal(10)]})
	assert.equal((await commit.finishStep(started.jobId)).verdict, 'approve')
})
