import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {moveClaims, moveWorkClaims} from '../omarchyd/resource/claims.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const HOST = 'abc123abc123'
const OTHER = 'def456def456'
const HOLD = 'aaa111aaa111'
const ALL = {manage: true, vms: true, containers: true}
const disk = (amount, at) => ({resource: 'disk', amount, ...(at ? {at} : {})})
const step = (machineId, ...list) => ({operation: 'vm.create', machineId, claims: list, releases: []})
const scratchStep = (guest) => ({operation: 'scratch.write', machineId: 'scratch', claims: [disk(10)], releases: [], ...(guest ? {guest} : {})})
const reading = (free, pool) => ({capacity: 2000, free, pool})
const fresh = (extra = {}) => ({memory: {capacity: 4000, free: 3000}, disk: reading(1500, '/dev/root'), roles: {vms: reading(400, '/dev/vm')}, ...extra})
const metrics = {disks: [{mount: '/', total: 2000, used: 1000}], mem: {total: 2000, used: 1000}}
const late = () => {
	throw new RpcError('BAD_GATEWAY', 'That computer didn’t answer in time')
}
const usual = (_id, args) => (args.folder ? {disk: reading(1500, '/dev/scratch')} : fresh())

async function until(check) {
	const end = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

async function service(t, {saved, ...options} = {}) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'resource-tolerant-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const dataDir = join(root, 'data')
	await mkdir(dataDir)
	await mkdir(join(root, 'scratch'))
	await writeFile(join(dataDir, 'resource-buffers.json'), JSON.stringify({disk: {fixed: 100}, memory: {fixed: 100}}))
	if (saved) await writeFile(join(dataDir, 'resource-scratch.json'), JSON.stringify(saved(root)))
	const world = {agents: [HOST, OTHER, HOLD].map((id) => ({id, name: id, online: true, allowed: {...ALL}, on: {...ALL}})), calls: [], answer: usual, metrics}
	const resource = await createResourceService({
		dataDir,
		home: root,
		unmountNas: async () => {},
		listAgents: async () => world.agents,
		sessionMetrics: async () => world.metrics,
		callAgent: async (id, name, args, timeout) => {
			world.calls.push({id, name, args, timeout})
			return world.answer(id, args)
		},
		slowRetryMs: 20,
		slowWaitMs: 3000,
		...options,
	})
	t.after(() => resource.requests.close())
	const hold = world.agents[2]
	const row = (id) => resource.facts.snapshot().machines[id]
	const verdict = async (proposal) => (await resource.evaluate(proposal)).verdict
	const call = async (name, input) => resource.procedures[name].run(input)
	const joined = {kind: 'joined', computerId: HOLD, path: '/srv/scratch'}
	return {root, dataDir, world, resource, hold, row, verdict, call, joined, gate: resource.gate}
}

test('server scratch that can’t be opened has no reading', async (t) => {
	const hidden = await service(t, {saved: (root) => ({kind: 'server', path: join(root, '.hidden')})})
	await mkdir(join(hidden.root, '.hidden'))
	await hidden.resource.facts.scanAll()
	assert.equal(hidden.row('scratch').state, 'missing')

	const system = await service(t, {saved: () => ({kind: 'server', path: '/etc'})})
	await system.resource.facts.scanAll()
	assert.equal(system.row('scratch').state, 'missing')

	const s = await service(t)
	const folder = join(s.root, 'scratch')
	await s.resource.scratch.set({kind: 'server', path: folder})
	await s.resource.facts.scanAll()
	assert.equal(s.row('scratch').state, 'current')
	assert.deepEqual(await readdir(folder), [])
	await symlink(s.root, join(folder, 'modc-scratch'))
	await s.resource.facts.scanAll()
	assert.equal(s.row('scratch').state, 'missing')
	await rm(folder, {recursive: true})
	await mkdir(join(s.root, '.hidden'))
	await symlink(join(s.root, '.hidden'), folder)
	await s.resource.facts.scanAll()
	assert.equal(s.row('scratch').state, 'missing')
})

test('joined scratch with a refused path is never asked', async (t) => {
	for (const answer of [usual, () => {
		throw new Error('Unknown action')
	}]) {
		const s = await service(t, {saved: () => ({kind: 'joined', computerId: HOLD, path: '/etc/scratch'})})
		s.world.answer = answer
		await s.resource.facts.scanAll()
		assert.equal(s.row('scratch').state, 'missing')
		assert.equal(s.world.calls.some((c) => c.args.folder), false)
	}
})

test('joined scratch follows the switches for the guest that needs it', async (t) => {
	for (const answer of [usual, () => {
		throw new Error('Unknown action')
	}]) {
		const s = await service(t)
		s.world.answer = answer
		await s.resource.scratch.set(s.joined)
		assert.equal(await s.verdict(scratchStep('vms')), 'approve')
		assert.deepEqual(s.world.calls.at(-1).args, {folder: '/srv/scratch', guest: 'vms'})
		s.hold.on.vms = false
		assert.equal(await s.verdict(scratchStep('vms')), 'reject')
		assert.equal(await s.verdict(scratchStep('containers')), 'approve')
		assert.equal(s.world.calls.at(-1).args.guest, 'containers')
		assert.equal(await s.verdict({steps: [scratchStep('containers'), scratchStep('vms')]}), 'reject')
		assert.equal(await s.verdict(scratchStep()), 'approve')
		s.hold.allowed.containers = false
		assert.equal(await s.verdict(scratchStep()), 'reject')
		assert.equal(await s.verdict(scratchStep('containers')), 'reject')
		Object.assign(s.hold, {allowed: {...ALL}, on: {...ALL, manage: false}})
		assert.equal(await s.verdict(scratchStep('vms')), 'reject')
		assert.equal(await s.verdict(scratchStep()), 'reject')
	}
})

test('the guest kind survives in the ledger for drain and later steps', async (t) => {
	const s = await service(t)
	await s.resource.scratch.set(s.joined)
	const move = {guestBytes: 600, sourceId: HOST, destId: OTHER, sourceAt: 'vms', destAt: 'apps'}
	const offer = {...moveClaims(move), scratchProposal: moveWorkClaims({...move, scratch: s.joined, needed: true, guest: 'containers'})}
	assert.deepEqual(offer.scratchProposal.steps.filter((one) => one.machineId === 'scratch').map((one) => one.guest), ['containers', 'containers'])
	const first = await s.gate.hold(step(OTHER, disk(1)))
	const turn = s.gate.hold(offer)
	await until(() => s.resource.ledger.nextQueued())
	s.world.calls.length = 0
	await s.gate.finish(first)
	const id = await turn
	assert.deepEqual(s.world.calls.filter((c) => c.args.folder).map((c) => c.args.guest), ['containers'])
	s.world.calls.length = 0
	await s.resource.commit.finishStep(id)
	assert.deepEqual(s.world.calls.filter((c) => c.args.folder).map((c) => c.args.guest), ['containers'])
})

test('saving a joined folder the connector refuses shows its error', async (t) => {
	const s = await service(t)
	s.world.answer = () => {
		throw new RpcError('BAD_GATEWAY', 'That scratch folder isn’t there.')
	}
	await assert.rejects(s.call('resource.scratch.set', s.joined), /That scratch folder isn’t there/)
	assert.deepEqual(s.resource.scratch.get(), {kind: 'none'})
	s.world.answer = usual
	assert.deepEqual(await s.call('resource.scratch.set', s.joined), s.joined)
	assert.equal(s.world.calls.at(-1).args.folder, '/srv/scratch')
})

test('saving a joined folder tolerates older, slow, and offline connectors', async (t) => {
	const s = await service(t)
	for (const answer of [() => {
		throw new Error('Unknown action')
	}, () => {
		throw new Error('This computer doesn’t allow managing')
	}, () => true, late, () => ({disk: null, slow: ['disk']})]) {
		s.world.answer = answer
		assert.deepEqual(await s.call('resource.scratch.set', s.joined), s.joined)
	}
	s.hold.online = false
	s.world.answer = () => {
		throw new Error('offline')
	}
	assert.deepEqual(await s.call('resource.scratch.set', s.joined), s.joined)
})

test('a timed-out reading falls back to the last good one, then to session metrics', async (t) => {
	const s = await service(t)
	s.world.answer = late
	assert.equal(await s.verdict(step(HOST, disk(800, 'vms'))), 'approve')
	assert.deepEqual(s.row(HOST).resources.disk, reading(1000, `${HOST}:/`))
	s.world.answer = usual
	await s.verdict(step(HOST, disk(1)))
	s.world.answer = late
	assert.equal(await s.verdict(step(HOST, disk(1200))), 'approve')
	assert.match((await s.resource.evaluate(step(HOST, disk(500, 'vms')))).reasons[0], /disk is short/)
	assert.equal(s.row(HOST).pools.vms.pool, `${HOST}:/dev/vm`)
	await s.resource.scratch.set(s.joined)
	s.world.answer = usual
	assert.equal(await s.verdict(scratchStep('vms')), 'approve')
	s.world.answer = late
	assert.equal(await s.verdict(scratchStep('vms')), 'approve')
	assert.equal(s.row('scratch').resources.disk.pool, `${HOLD}:/dev/scratch`)
	await s.resource.scratch.set({...s.joined, path: '/srv/other'})
	assert.equal(await s.verdict(scratchStep('vms')), 'reject')
})

test('a slow disk on the connector reuses its last good reading', async (t) => {
	const s = await service(t)
	const slow = () => fresh({disk: null, roles: {vms: null}, slow: ['disk', 'vms']})
	s.world.answer = slow
	assert.equal(await s.verdict(step(HOST, disk(800))), 'approve')
	assert.equal(s.row(HOST).resources.disk.pool, `${HOST}:/`)
	assert.match((await s.resource.evaluate(step(HOST, disk(1, 'vms')))).reasons[0], /disk is missing/)
	s.world.answer = usual
	await s.verdict(step(HOST, disk(1)))
	s.world.answer = slow
	assert.equal(await s.verdict(step(HOST, disk(1200))), 'approve')
	assert.equal(await s.verdict(step(HOST, disk(200, 'vms'))), 'approve')
	s.world.answer = () => fresh({roles: {vms: null}})
	assert.match((await s.resource.evaluate(step(HOST, disk(1, 'vms')))).reasons[0], /disk is missing/)
})

test('other connector failures still leave facts suspect', async (t) => {
	const s = await service(t)
	await s.verdict(step(HOST, disk(1)))
	s.world.answer = () => {
		throw new RpcError('BAD_GATEWAY', 'The computer went offline')
	}
	assert.match((await s.resource.evaluate(step(HOST, disk(1)))).reasons[0], /suspect/)
})

async function served(s, proposal) {
	const procedures = {'machines.create': {kind: 'mutation', run: async () => s.gate.finish(await s.gate.hold(proposal))}}
	await s.resource.requests.serve(procedures, (userId) => ({userId}))
	return procedures['machines.create'].run({}, {req: {}, auth: {userId: 'owner'}})
}

for (const [label, slow] of [
	['a slow disk', () => fresh({roles: {vms: null}, slow: ['vms']})],
	['a timeout', late],
]) {
	test(`${label} at its turn keeps a queued request waiting`, async (t) => {
		const s = await service(t, {lastGoodMs: 0})
		s.world.metrics = null
		const first = await s.gate.hold(step(OTHER, disk(1)))
		const {jobId} = await served(s, step(HOST, disk(100, 'vms')))
		s.world.answer = slow
		await s.gate.finish(first)
		assert.equal(s.resource.ledger.job(jobId).state, 'queued')
		await new Promise((resolve) => setTimeout(resolve, 60))
		assert.equal(s.resource.ledger.job(jobId).state, 'queued')
		s.world.answer = usual
		await until(() => s.resource.ledger.job(jobId).state === 'confirmed')
	})
}

test('a waiter inside the server also outlasts a slow reading', async (t) => {
	const s = await service(t, {lastGoodMs: 0})
	const first = await s.gate.hold(step(OTHER, disk(1)))
	const turn = s.gate.hold(step(HOST, disk(100, 'vms')))
	turn.catch(() => {})
	await until(() => s.resource.ledger.nextQueued())
	const id = s.resource.ledger.nextQueued().id
	s.world.answer = () => fresh({roles: {vms: null}, slow: ['vms']})
	await s.gate.finish(first)
	assert.equal(s.resource.ledger.job(id).state, 'queued')
	s.world.answer = usual
	assert.equal(await turn, id)
})

test('a disk that stays slow eventually ends the wait', async (t) => {
	const s = await service(t, {lastGoodMs: 0, slowWaitMs: 80})
	const first = await s.gate.hold(step(OTHER, disk(1)))
	const {jobId} = await served(s, step(HOST, disk(100, 'vms')))
	s.world.answer = () => fresh({roles: {vms: null}, slow: ['vms']})
	await s.gate.finish(first)
	await until(() => s.resource.ledger.job(jobId).state === 'released')
})

test('a timeout keeps a role that had no reading missing', async (t) => {
	const s = await service(t)
	s.world.answer = () => fresh({roles: {vms: null}})
	await s.verdict(step(HOST, disk(1)))
	s.world.answer = late
	assert.match((await s.resource.evaluate(step(HOST, disk(1, 'vms')))).reasons[0], /disk is missing/)
	assert.equal(await s.verdict(step(HOST, disk(1, 'apps'))), 'approve')
})
