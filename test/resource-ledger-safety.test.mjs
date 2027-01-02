import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import * as ledgerModule from '../omarchyd/resource/ledger.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'

const {createLedger} = ledgerModule
const buffers = {disk: {fixed: 100}, memory: {fixed: 100}}
const facts = {revision: 1, machines: {server: {id: 'server', state: 'current', resources: {disk: {capacity: 2000, free: 1000}}}}}
const step = (amount = 100, machineId = 'server') => ({operation: 'vm.create', machineId, claims: [{resource: 'disk', amount}], releases: []})
const job = (id, state, extra = {}) => ({id, state, stepIndex: 0, machineId: 'server', steps: [step()], ...extra})
const promise = (jobId, amount = 100) => ({jobId, machineId: 'server', resource: 'disk', amount})
const resume = (input = {name: 'box'}) => ({procedure: 'machines.create', input, userId: 'owner'})

async function tempDir(t) {
	const dir = await mkdtemp(join(os.tmpdir(), 'resource-safety-'))
	t.after(() => rm(dir, {recursive: true, force: true}))
	return dir
}

async function seeded(t, jobs = [], promises = []) {
	const file = join(await tempDir(t), 'resource-ledger.json')
	await writeFile(file, JSON.stringify({promises, jobs}))
	const ledger = createLedger({file})
	await ledger.load()
	const jam = async () => {
		await rm(file)
		await mkdir(file)
	}
	const unjam = () => rm(file, {recursive: true})
	return {file, ledger, jam, unjam, stored: async () => JSON.parse(await readFile(file, 'utf8'))}
}

function gateOn(ledger) {
	const commit = createCommit({ledger, facts, buffers})
	return createGate({facts: {scan: async () => {}, scanAll: async () => {}}, ledger, commit, evaluateOnly: (next, snap) => evaluate(next, facts, snap ?? ledger.unfinished(), buffers)})
}

async function until(check) {
	const end = Date.now() + 3000
	while (!check()) {
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

test('inherited 1.1.0 jobs that hold no scratch are released on load', async (t) => {
	const old = (id, state, steps = [step()]) => job(id, state, {steps, proposal: {steps}})
	const dir = await tempDir(t)
	const file = join(dir, 'resource-ledger.json')
	const jobs = [old('stuck', 'unresolved'), old('run', 'running'), old('held', 'committed'), old('done', 'confirmed'), old('scratch', 'unresolved', [step(100, 'scratch'), step()]), old('scratch-run', 'running', [step(), step(5, 'scratch')]), job('current', 'unresolved')]
	await writeFile(file, JSON.stringify({jobs, promises: ['stuck', 'run', 'held', 'scratch', 'scratch-run', 'current'].map((id) => promise(id))}))
	const resource = await createResourceService({dataDir: dir, home: dir, unmountNas: async () => {}})
	const states = Object.fromEntries(resource.ledger.snapshot().jobs.map((row) => [row.id, row.state]))
	assert.deepEqual(states, {stuck: 'released', run: 'released', held: 'released', done: 'confirmed', scratch: 'unresolved', 'scratch-run': 'unresolved', current: 'unresolved'})
	assert.deepEqual(resource.ledger.snapshot().promises.map((row) => row.jobId), ['scratch', 'scratch-run', 'current'])
	const stored = JSON.parse(await readFile(file, 'utf8'))
	assert.equal(stored.jobs.find((row) => row.id === 'stuck').state, 'released')
	assert.equal(stored.promises.length, 3)
})

test('the queue reason says where to release an unresolved job', () => {
	const verdict = evaluate(step(), facts, {promises: [promise('stuck')], jobs: [job('stuck', 'unresolved')]}, buffers)
	assert.equal(verdict.verdict, 'queue')
	assert.match(verdict.reasons[0], /needs the owner’s attention/)
	assert.match(verdict.reasons[0], /Home/)
	assert.match(verdict.reasons[0], /Settings/)
})

test('a rejection caused by an unresolved job’s promises says how to release it', () => {
	const ledger = {promises: [promise('stuck', 600)], jobs: [job('stuck', 'unresolved', {steps: [step(600)]})]}
	const caused = evaluate(step(500), facts, ledger, buffers)
	assert.equal(caused.verdict, 'reject')
	assert.equal(caused.reasons[0], 'step 1 vm.create: disk is short')
	assert.match(caused.reasons[1] ?? '', /needs the owner’s attention.*Home/)
	assert.deepEqual(evaluate(step(5000), facts, ledger, buffers).reasons, ['step 1 vm.create: disk is short'])
	assert.deepEqual(evaluate(step(10, 'gone'), facts, ledger, buffers).reasons, ['step 1 vm.create: facts are missing'])
})

test('a failed write leaves no approved job behind', async (t) => {
	const {ledger, jam, unjam, stored} = await seeded(t, [job('old', 'confirmed')])
	await jam()
	await assert.rejects(ledger.recordApprove(step(), 1))
	assert.equal(ledger.running(), null)
	assert.deepEqual(ledger.snapshot(), {promises: [], jobs: [job('old', 'confirmed')]})
	await unjam()
	const next = await ledger.recordApprove(step(), 1)
	assert.deepEqual((await stored()).jobs.map((row) => row.id), ['old', next.id])
})

test('a failed write leaves a queued job queued with its descriptor', async (t) => {
	const waiting = job('wait', 'queued', {queueOrder: 1, resume: resume()})
	const {ledger, jam, unjam} = await seeded(t, [waiting])
	await jam()
	await assert.rejects(ledger.markRunning('wait'))
	assert.deepEqual(ledger.snapshot(), {promises: [], jobs: [waiting]})
	assert.equal(ledger.nextQueued().id, 'wait')
	await unjam()
	assert.equal((await ledger.markRunning('wait')).state, 'running')
})

test('a failed write leaves no queued job behind', async (t) => {
	const {ledger, jam} = await seeded(t, [job('run', 'running')])
	await jam()
	await assert.rejects(ledger.recordQueue(step(), 1))
	assert.equal(ledger.nextQueued(), null)
})

for (const [how, end] of [['finish', (gate, id) => gate.finish(id)], ['release', (gate, id) => gate.release(id)]]) {
	test(`${how} still drains the queue when its write fails`, async (t) => {
		const {ledger} = await seeded(t)
		const flaky = {...ledger}
		const gate = gateOn(flaky)
		const first = await gate.hold(step())
		if (how === 'release') await gate.unresolve(first, 'stuck')
		const turn = gate.hold(step(50))
		turn.catch(() => {})
		await until(() => ledger.nextQueued())
		const waiting = ledger.nextQueued().id
		for (const name of ['confirm', 'release']) {
			flaky[name] = async (...args) => {
				await ledger[name](...args)
				throw new Error('disk full')
			}
		}
		await assert.rejects(end(gate, first), /disk full/)
		assert.equal(ledger.job(waiting).state, 'running')
		assert.equal(await turn, waiting)
	})
}

test('the queue has a length limit', async (t) => {
	const limit = ledgerModule.MAX_QUEUED
	assert.ok(limit >= 50)
	const {ledger} = await seeded(t, [job('run', 'running'), ...Array.from({length: limit - 1}, (_, i) => job(`w${i}`, 'queued', {queueOrder: i + 1}))])
	await ledger.recordQueue(step(), 1)
	await assert.rejects(ledger.recordQueue(step(), 1), {code: 'PRECONDITION_FAILED'})
	await assert.rejects(gateOn(ledger).hold(step()), {code: 'PRECONDITION_FAILED'})
	assert.equal(ledger.unfinished().jobs.length, limit + 1)
	await ledger.release('w0')
	assert.equal((await ledger.recordQueue(step(), 1)).state, 'queued')
})

test('a queued descriptor has a size limit', async (t) => {
	const limit = ledgerModule.MAX_DESCRIPTOR
	assert.ok(limit >= 64 * 1024)
	const {ledger} = await seeded(t, [job('run', 'running')])
	await ledger.recordQueue(step(), 1, {resume: resume({name: 'x'.repeat(limit / 2)})})
	const huge = 'x'.repeat(limit + 1)
	await assert.rejects(ledger.recordQueue(step(), 1, {resume: resume({name: huge})}), {code: 'PRECONDITION_FAILED'})
	await assert.rejects(ledger.recordQueue(step(), 1, {resume: resume({password: huge})}), {code: 'PRECONDITION_FAILED'})
	await assert.rejects(ledger.recordQueue({...step(), operation: huge}, 1, {manual: true}), {code: 'PRECONDITION_FAILED'})
	assert.equal(ledger.unfinished().jobs.length, 2)
})
