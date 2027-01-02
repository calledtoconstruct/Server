import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'
import {openScratchWork} from '../omarchyd/resource/scratch-files.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'
import {ALLOWED} from '../server/app.mjs'

const HOST = 'abc123abc123'
const NAS = {kind: 'nas', host: 'nas.local', share: 'scratch', folder: 'work', username: 'owner', password: 'scratch-secret'}

function proposal(amount = 100, machineId = HOST, operation = 'vm.create') {
	return {operation, machineId, claims: [{resource: 'disk', amount}], releases: []}
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check) {
	const end = Date.now() + 3000
	while (!check()) {
		if (Date.now() > end) throw new Error('timed out')
		await tick(5)
	}
}

async function tempRoot(t) {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-jobs-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	await mkdir(join(root, 'data'))
	await mkdir(join(root, 'scratch'))
	await writeFile(join(root, 'data', 'resource-buffers.json'), JSON.stringify({disk: {fixed: 100}, memory: {fixed: 100}}))
	return root
}

async function service(t, root) {
	root ??= await tempRoot(t)
	const dataDir = join(root, 'data')
	const unmounts = []
	const resource = await createResourceService({
		dataDir,
		home: root,
		listAgents: async () => [{id: HOST, online: true, metrics: {disks: [{mount: '/', total: 2000, used: 1000}], mem: {total: 2000, used: 1000}}}],
		unmountNas: async () => {
			unmounts.push(resource.scratch.get())
		},
		runSmb: async () => '\t\t1000 blocks of size 4096. 500 blocks available\n',
	})
	const call = async (name, input) => resource.procedures[name].run(input)
	const queued = () => resource.ledger.snapshot().jobs.filter((job) => job.state === 'queued').map((job) => job.id)
	async function enqueue(next = proposal()) {
		const before = queued().length
		const turn = resource.gate.hold(next).then((id) => ({id}), (error) => ({error}))
		await until(() => queued().length > before)
		return {id: queued().at(-1), turn}
	}
	return {
		root,
		resource,
		unmounts,
		call,
		enqueue,
		queued,
		gate: resource.gate,
		ledger: resource.ledger,
		scratch: join(root, 'scratch'),
		stored: async () => JSON.parse(await readFile(join(dataDir, 'resource-ledger.json'), 'utf8')),
	}
}

const code = (want) => (error) => error.code === want

test('the new procedures have the right kind and are allowed through the server', async (t) => {
	const {resource} = await service(t)
	assert.equal(resource.procedures['resource.jobs']?.kind, 'query')
	assert.equal(resource.procedures['resource.release']?.kind, 'mutation')
	assert.equal(ALLOWED['resource.jobs'], 'query')
	assert.equal(ALLOWED['resource.release'], 'mutation')
})

test('a job interrupted by a restart holds the queue until the owner releases it', async (t) => {
	const first = await service(t)
	const id = await first.gate.hold(proposal())
	const again = await service(t, first.root)
	assert.equal(again.ledger.job(id).state, 'unresolved')
	assert.equal(again.ledger.snapshot().promises.length, 1)
	const verdict = await again.call('resource.evaluate', proposal())
	assert.equal(verdict.verdict, 'queue')
	assert.match(verdict.reasons[0], /needs the owner’s attention/)
	const waiting = await again.enqueue()
	await again.gate.drain()
	assert.deepEqual(again.queued(), [waiting.id])
	const released = await again.call('resource.release', {jobId: id})
	assert.equal(released.id, id)
	assert.equal(released.state, 'released')
	assert.deepEqual(await waiting.turn, {id: waiting.id})
	assert.deepEqual(again.ledger.snapshot().promises.map((row) => row.jobId), [waiting.id])
})

test('drain and evaluate agree on every job state', async (t) => {
	const root = await tempRoot(t)
	const facts = {revision: 1, machines: {[HOST]: {id: HOST, state: 'current', resources: {disk: {capacity: 2000, free: 1000}}}}}
	const buffers = {disk: {fixed: 100}}
	for (const state of ['running', 'committed', 'unresolved', 'confirmed', 'released']) {
		const file = join(root, `${state}.json`)
		const job = {id: 'ahead', state, stepIndex: 0, machineId: HOST, steps: [proposal()]}
		await writeFile(file, JSON.stringify({promises: [], jobs: [job]}))
		const ledger = createLedger({file})
		await ledger.load()
		const commit = createCommit({ledger, facts, buffers})
		let turn
		const gate = createGate({
			facts: {scan: async () => {}, scanAll: async () => {}},
			ledger,
			commit,
			evaluateOnly: (next, snap) => evaluate(next, facts, snap ?? ledger.unfinished(), buffers),
		})
		const blocks = evaluate(proposal(), facts, ledger.unfinished(), buffers).verdict === 'queue'
		assert.equal(blocks, !['confirmed', 'released'].includes(state), state)
		if (blocks) {
			turn = gate.hold(proposal())
			await until(() => ledger.nextQueued())
		} else {
			await ledger.recordQueue(proposal(), 1)
		}
		await gate.drain()
		assert.equal(Boolean(ledger.nextQueued()), blocks, state)
		if (blocks) {
			await ledger.release('ahead')
			await gate.drain()
			assert.equal(ledger.job(await turn).state, 'running')
		}
	}
})

test('resource.jobs lists unfinished jobs first and then recent history', async (t) => {
	const s = await service(t)
	assert.deepEqual(await s.call('resource.jobs'), [])
	const done = await s.gate.hold(proposal(10))
	await s.gate.finish(done)
	const dropped = await s.gate.hold(proposal(20))
	await s.ledger.release(dropped)
	await s.call('resource.scratch.set', {kind: 'server', path: s.scratch})
	const steps = [proposal(30, 'scratch', 'scratch.write'), proposal(40, HOST, 'guest.move')]
	const held = await s.gate.hold({steps})
	await s.resource.commit.finishStep(held)
	await s.gate.unresolve(held, 'The copy is on scratch.')
	const waiting = await s.enqueue(proposal(50))
	const jobs = await s.call('resource.jobs')
	assert.deepEqual(jobs.map((job) => [job.id, job.state]), [[held, 'unresolved'], [waiting.id, 'queued'], [dropped, 'released'], [done, 'confirmed']])
	assert.deepEqual(jobs[0], {id: held, state: 'unresolved', operation: 'scratch.write', machineId: 'scratch', steps, stepIndex: 1, usesScratch: true, note: 'The copy is on scratch.'})
	assert.deepEqual(jobs[1], {id: waiting.id, state: 'queued', operation: 'vm.create', machineId: HOST, steps: [proposal(50)], stepIndex: 0, usesScratch: false})
	jobs[0].steps.length = 0
	assert.equal(s.ledger.job(held).steps.length, 2)
})

test('releasing a queued job rejects its waiter and leaves the running job alone', async (t) => {
	const s = await service(t)
	const running = await s.gate.hold(proposal())
	const first = await s.enqueue()
	const second = await s.enqueue()
	await s.call('resource.release', {jobId: first.id})
	const {error} = await first.turn
	assert.equal(error.code, 'PRECONDITION_FAILED')
	assert.match(error.message, /released/)
	assert.equal(s.ledger.job(first.id).state, 'released')
	assert.equal(s.ledger.job(running).state, 'running')
	assert.deepEqual(s.queued(), [second.id])
	await s.gate.finish(running)
	assert.deepEqual(await second.turn, {id: second.id})
})

test('a running job started by direct resource.commit is manual and can be released', async (t) => {
	const s = await service(t)
	const direct = await s.call('resource.commit', proposal())
	assert.equal(direct.verdict, 'approve')
	assert.equal((await s.stored()).jobs[0].manual, true)
	assert.equal((await s.call('resource.jobs'))[0].manual, true)
	const later = await s.call('resource.commit', proposal())
	assert.equal(later.verdict, 'queue')
	assert.equal(s.ledger.job(later.jobId).manual, true)
	const waiting = await s.enqueue()
	assert.equal('manual' in s.ledger.job(waiting.id), false)
	await s.call('resource.release', {jobId: direct.jobId})
	assert.equal(s.ledger.job(direct.jobId).state, 'released')
	assert.deepEqual(await waiting.turn, {id: waiting.id})
})

test('other running jobs, finished jobs, and unknown jobs cannot be released', async (t) => {
	const s = await service(t)
	const running = await s.gate.hold({...proposal(), manual: true, steps: [{...proposal(), manual: true}]})
	assert.equal('manual' in s.ledger.job(running), false)
	await assert.rejects(s.call('resource.release', {jobId: running}), code('PRECONDITION_FAILED'))
	assert.equal(s.ledger.job(running).state, 'running')
	assert.equal(s.ledger.snapshot().promises.length, 1)
	await s.gate.finish(running)
	await assert.rejects(s.call('resource.release', {jobId: running}), code('PRECONDITION_FAILED'))
	assert.equal(s.ledger.job(running).state, 'confirmed')
	await assert.rejects(s.call('resource.release', {jobId: 'missing'}), code('NOT_FOUND'))
	await assert.rejects(s.call('resource.release', {}), code('BAD_REQUEST'))
	await assert.rejects(s.call('resource.release', null), code('BAD_REQUEST'))
})

test('releasing a job keeps its scratch files', async (t) => {
	const s = await service(t)
	const place = await s.call('resource.scratch.set', {kind: 'server', path: s.scratch})
	const work = await openScratchWork({place, guest: 'vms'})
	await writeFile(join(work.dir, 'disk0.qcow2'), 'only copy')
	const id = await s.gate.hold(proposal(10, 'scratch', 'scratch.write'))
	await s.gate.unresolve(id, 'The copy is on scratch.')
	await s.call('resource.release', {jobId: id})
	assert.equal(await readFile(join(work.dir, 'disk0.qcow2'), 'utf8'), 'only copy')
	assert.deepEqual(s.unmounts, [])
	assert.deepEqual(s.resource.scratch.get(), place)
	assert.equal((await s.call('resource.jobs'))[0].note, 'The copy is on scratch.')
})

test('unresolve keeps the promises, stores a short note, and holds the queue', async (t) => {
	const s = await service(t)
	const id = await s.gate.hold(proposal())
	const waiting = await s.enqueue()
	const promises = s.ledger.snapshot().promises
	await s.gate.unresolve(id, `The copy is\nin /srv/scratch. ${'x'.repeat(2000)}`)
	const stored = await s.stored()
	const row = stored.jobs.find((job) => job.id === id)
	assert.equal(row.state, 'unresolved')
	assert.deepEqual(stored.promises, promises)
	assert.match(row.note, /^The copy is in \/srv\/scratch\. x/)
	assert.ok(row.note.length <= 500)
	await s.gate.finish(id)
	assert.equal(s.ledger.job(id).state, 'unresolved')
	assert.deepEqual(s.ledger.snapshot().promises, promises)
	assert.deepEqual(s.queued(), [waiting.id])
	await s.gate.unresolve(waiting.id, 'not started')
	assert.deepEqual(s.queued(), [waiting.id])
	await s.gate.unresolve(null, 'nothing')
	await s.gate.unresolve('missing', 'nothing')
})

test('finish and unresolve leave a released job released', async (t) => {
	const s = await service(t)
	const id = await s.gate.hold(proposal())
	await s.gate.unresolve(id, 'Look on scratch.')
	await s.call('resource.release', {jobId: id})
	await s.gate.finish(id)
	await s.gate.unresolve(id, 'Too late.')
	assert.equal(s.ledger.job(id).state, 'released')
	assert.equal(s.ledger.job(id).note, 'Look on scratch.')
	const done = await s.gate.hold(proposal())
	await s.gate.finish(done)
	await s.gate.unresolve(done, 'Too late.')
	assert.equal(s.ledger.job(done).state, 'confirmed')
})

test('finish still drains after the last step confirmed the job', async (t) => {
	const s = await service(t)
	const id = await s.gate.hold({steps: [proposal()]})
	const waiting = await s.enqueue()
	assert.equal((await s.resource.commit.finishStep(id)).done, true)
	await s.gate.finish(id)
	assert.deepEqual(await waiting.turn, {id: waiting.id})
})

test('a step check under way does not revive a job that became unresolved', async (t) => {
	const root = await tempRoot(t)
	const ledger = createLedger({file: join(root, 'ledger.json')})
	await ledger.load()
	const facts = {revision: 1, machines: {[HOST]: {id: HOST, state: 'current', resources: {disk: {capacity: 2000, free: 1000}}}}}
	let during = async () => {}
	const commit = createCommit({
		ledger,
		facts: async () => {
			await during()
			return facts
		},
		buffers: {disk: {fixed: 100}},
	})
	const {jobId} = await commit({steps: [proposal(), proposal()]})
	during = () => ledger.markUnresolved(jobId)
	assert.equal(await commit.finishStep(jobId), null)
	assert.equal(ledger.job(jobId).state, 'unresolved')
	assert.equal(ledger.job(jobId).stepIndex, 0)
})

test('a release that races a drain does not start the released job', async (t) => {
	const root = await tempRoot(t)
	const ledger = createLedger({file: join(root, 'ledger.json')})
	await ledger.load()
	const facts = {revision: 1, machines: {[HOST]: {id: HOST, state: 'current', resources: {disk: {capacity: 2000, free: 1000}}}}}
	const buffers = {disk: {fixed: 100}}
	let open
	const closed = new Promise((resolve) => {
		open = resolve
	})
	let scanning = false
	const gate = createGate({
		facts: {
			scan: async () => {},
			scanAll: async () => {
				scanning = true
				await closed
			},
		},
		ledger,
		commit: createCommit({ledger, facts, buffers}),
		evaluateOnly: (next, snap) => evaluate(next, facts, snap ?? ledger.unfinished(), buffers),
	})
	const first = await gate.hold(proposal())
	const second = gate.hold(proposal())
	await until(() => ledger.nextQueued())
	const {id} = ledger.nextQueued()
	const finishing = gate.finish(first)
	await until(() => scanning)
	const releasing = assert.rejects(gate.release(id), code('PRECONDITION_FAILED'))
	await tick()
	open()
	await finishing
	await releasing
	assert.equal(await second, id)
	assert.equal(ledger.job(id).state, 'running')
})

test('the scratch place cannot change while an unfinished job holds scratch', async (t) => {
	const s = await service(t)
	const place = await s.call('resource.scratch.set', NAS)
	const next = {kind: 'server', path: s.scratch}
	const refused = async () => {
		const cleared = await s.call('resource.scratch.clear').catch((error) => error)
		const changed = await s.call('resource.scratch.set', next).catch((error) => error)
		assert.equal(changed.code, 'PRECONDITION_FAILED')
		assert.equal(changed.message, cleared.message)
		assert.deepEqual(s.resource.scratch.get(), place)
		assert.equal(s.resource.scratch.secret(), 'scratch-secret')
		assert.deepEqual(s.unmounts, [])
	}
	const plain = await s.gate.hold(proposal())
	const waiting = await s.enqueue(proposal(10, 'scratch', 'scratch.write'))
	await refused()
	await s.gate.finish(plain)
	await waiting.turn
	await refused()
	await s.gate.unresolve(waiting.id, 'Look on scratch.')
	await refused()
	await s.call('resource.release', {jobId: waiting.id})
	const other = await s.gate.hold(proposal())
	assert.deepEqual(await s.call('resource.scratch.set', next), next)
	assert.equal(s.unmounts.length, 1)
	await s.gate.finish(other)
})
