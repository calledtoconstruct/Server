import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {moveClaims, moveWorkClaims} from '../omarchyd/resource/claims.mjs'
import {internalOf} from '../omarchyd/resource/internal.mjs'
import {createMoveSequence} from '../omarchyd/resource/move-sequence.mjs'
import {GATED_PROCEDURES} from '../omarchyd/resource/requests.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const HOST = 'abc123abc123'
const OTHER = 'def456def456'
const AHEAD = 'This request can proceed only after the jobs ahead of it complete.'

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check) {
	const end = Date.now() + 4000
	for (;;) {
		const value = await check()
		if (value) return value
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

function proposal(amount = 100, machineId = HOST, operation = 'vm.create') {
	return {operation, machineId, claims: [{resource: 'disk', amount}], releases: []}
}

async function tempRoot(t) {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-requests-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	await mkdir(join(root, 'data'))
	await writeFile(join(root, 'data', 'resource-buffers.json'), JSON.stringify({disk: {fixed: 100}, memory: {fixed: 100}}))
	return root
}

async function service(t, {root, world = {online: true, used: 1000}, run, serve = true, reconnectWaitMs = 2000, extra = {}} = {}) {
	root ??= await tempRoot(t)
	const dataDir = join(root, 'data')
	const resource = await createResourceService({
		dataDir,
		home: root,
		reconnectWaitMs,
		unmountNas: async () => {},
		listAgents: async () => [HOST, OTHER].map((id) => ({
			id,
			online: world.online,
			metrics: {disks: [{mount: '/', total: 2000, used: id === HOST ? world.used : 0}], mem: {total: 2000, used: 1000}},
		})),
	})
	t.after(() => resource.requests.close())
	const calls = []
	const users = new Map([['owner', {userId: 'owner', role: 'owner'}], ['sam', {userId: 'sam', role: 'member'}]])
	const work = run ?? (async (input, ctx, call) => {
		call.job = await resource.gate.hold(proposal(input.amount ?? 100))
		await resource.gate.finish(call.job)
		return {done: true}
	})
	const procedures = {
		'machines.create': {
			kind: 'mutation',
			run: async (input, ctx) => {
				const call = {input: structuredClone(input), ctx}
				calls.push(call)
				return work(input, ctx, call, resource)
			},
		},
		'machines.list': {kind: 'query', run: async () => []},
		...extra,
	}
	const list = procedures['machines.list']
	const start = () => resource.requests.serve(procedures, (userId) => users.get(userId) ?? null)
	if (serve) await start()
	const external = (input, userId = 'owner', name = 'machines.create') => procedures[name].run(input, {req: {}, res: {}, auth: {userId, kind: 'native', bearer: 'bearer-value'}})
	const internal = (input) => procedures['machines.create'].run(input, {auth: {userId: 'owner'}})
	const replays = () => calls.filter((call) => !call.ctx?.req)
	return {
		root,
		world,
		resource,
		gate: resource.gate,
		ledger: resource.ledger,
		procedures,
		list,
		users,
		calls,
		replays,
		start,
		external,
		internal,
		state: (id) => resource.ledger.job(id)?.state,
		text: () => readFile(join(dataDir, 'resource-ledger.json'), 'utf8'),
	}
}

test('the wrapped list names the gated mutations', async (t) => {
	for (const name of ['machines.create', 'machines.start', 'machines.resume', 'machines.resizeDisk', 'machines.backup', 'machines.restoreBackup', 'machines.restoreOrphaned', 'machines.move', 'machines.exchange', 'containers.create', 'containers.start', 'containers.setResources', 'containers.backup', 'containers.restoreBackup', 'containers.move', 'apps.install', 'resource.moveSequence']) {
		assert.ok(GATED_PROCEDURES.includes(name), name)
	}
	const s = await service(t)
	assert.equal(s.procedures['machines.list'], s.list)
})

test('an approved external call answers as before and stores no descriptor', async (t) => {
	const s = await service(t)
	assert.deepEqual(await s.external({name: 'one'}), {done: true})
	assert.equal('resume' in (await s.ledger.snapshot()).jobs[0], false)
})

test('a queued external call answers at once and stores what it needs to resume', async (t) => {
	const s = await service(t)
	await s.gate.hold(proposal())
	const answer = await s.external({name: 'one', amount: 50})
	assert.deepEqual(answer, {queued: true, jobId: s.ledger.nextQueued().id, reasons: [AHEAD]})
	assert.deepEqual(JSON.parse(await s.text()).jobs[1].resume, {procedure: 'machines.create', input: {name: 'one', amount: 50}, userId: 'owner'})
	assert.equal((await s.text()).includes('bearer-value'), false)
})

test('other errors pass through the wrapper', async (t) => {
	const s = await service(t, {run: async () => {
		throw new RpcError('CONFLICT', 'taken')
	}})
	await assert.rejects(s.external({}), /taken/)
})

test('the replay runs once in the background and adopts the job', async (t) => {
	const pause = latch()
	t.after(pause.open)
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		call.job = await gate.hold(proposal())
		await pause.closed
		await gate.finish(call.job)
	}})
	const first = await s.gate.hold(proposal())
	const {jobId} = await s.external({name: 'one'})
	await s.gate.finish(first)
	assert.equal(s.state(jobId), 'running')
	await s.gate.drain()
	await until(() => s.replays()[0]?.job)
	assert.equal(s.replays().length, 1)
	assert.equal(s.replays()[0].job, jobId)
	assert.deepEqual(s.replays()[0].input, {name: 'one'})
	assert.deepEqual(s.replays()[0].ctx, {auth: {userId: 'owner', role: 'owner'}})
	assert.equal(s.ledger.snapshot().jobs.length, 2)
	assert.equal('resume' in s.ledger.job(jobId), false)
	pause.open()
	await until(() => s.state(jobId) === 'confirmed')
	assert.equal(s.replays().length, 1)
})

test('queued replays run one after another', async (t) => {
	const s = await service(t)
	const first = await s.gate.hold(proposal())
	const a = await s.external({name: 'a'})
	const b = await s.external({name: 'b'})
	await s.gate.finish(first)
	await until(() => s.state(b.jobId) === 'confirmed')
	assert.deepEqual(s.replays().map((call) => call.job), [a.jobId, b.jobId])
})

test('a replay that ends or throws before adopting releases the job with a note', async (t) => {
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		if (!ctx.req && input.name === 'throw') throw new RpcError('FORBIDDEN', 'Only the owner')
		if (!ctx.req && input.name === 'skip') return true
		call.job = await gate.hold(proposal())
		await gate.finish(call.job)
	}})
	const first = await s.gate.hold(proposal())
	const thrown = await s.external({name: 'throw'})
	const skipped = await s.external({name: 'skip'})
	const fine = await s.external({name: 'fine'})
	await s.gate.finish(first)
	await until(() => s.state(fine.jobId) === 'confirmed')
	assert.equal(s.state(thrown.jobId), 'released')
	assert.match(s.ledger.job(thrown.jobId).note, /Only the owner/)
	assert.equal(s.state(skipped.jobId), 'released')
	assert.ok(s.ledger.job(skipped.jobId).note)
	assert.deepEqual(s.ledger.snapshot().promises, [])
})

test('a replay for a user who is gone is released without running', async (t) => {
	const s = await service(t)
	const first = await s.gate.hold(proposal())
	const gone = await s.external({name: 'a'}, 'sam')
	const next = await s.external({name: 'b'})
	s.users.delete('sam')
	await s.gate.finish(first)
	await until(() => s.state(next.jobId) === 'confirmed')
	assert.equal(s.state(gone.jobId), 'released')
	assert.ok(s.ledger.job(gone.jobId).note)
	assert.deepEqual(s.replays().map((call) => call.input.name), ['b'])
})

test('a queued request that no longer fits is released with the reason', async (t) => {
	const s = await service(t)
	const first = await s.gate.hold(proposal())
	const {jobId} = await s.external({amount: 500})
	s.world.used = 1800
	await s.gate.finish(first)
	assert.equal(s.state(jobId), 'released')
	assert.match(s.ledger.job(jobId).note, /disk is short/)
	assert.equal(s.replays().length, 0)
})

test('a different operation releases the job and commits normally', async (t) => {
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		call.job = await gate.hold(proposal(100, HOST, ctx.req ? 'vm.create' : 'vm.start'))
		await gate.finish(call.job)
	}})
	const first = await s.gate.hold(proposal())
	const {jobId} = await s.external({})
	await s.gate.finish(first)
	await until(() => s.replays()[0]?.job)
	assert.notEqual(s.replays()[0].job, jobId)
	assert.equal(s.state(jobId), 'released')
	assert.equal(s.ledger.job(s.replays()[0].job).steps[0].operation, 'vm.start')
})

test('only the first hold in a replay adopts', async (t) => {
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		call.job = await gate.hold(proposal())
		await gate.finish(call.job)
		call.again = await gate.hold(proposal())
		await gate.finish(call.again)
	}})
	const first = await s.gate.hold(proposal())
	const {jobId} = await s.external({})
	await s.gate.finish(first)
	await until(() => s.replays()[0]?.again)
	assert.equal(s.replays()[0].job, jobId)
	assert.notEqual(s.replays()[0].again, jobId)
})

test('an adopted scratch job keeps its scratch and is not counted against itself', async (t) => {
	const scratchSteps = [
		proposal(1500, 'scratch', 'scratch.write'),
		proposal(800, HOST, 'vm.create'),
	]
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		const offer = ctx.req
			? {...proposal(1500), scratchProposal: {steps: scratchSteps}}
			: {...proposal(800), scratchProposal: {steps: scratchSteps}}
		call.preview = await gate.preview(offer)
		call.adoptable = gate.adoptable()
		call.job = await gate.hold(offer)
		call.after = gate.adoptable()
		call.scratch = gate.usesScratch(call.job)
		await gate.finish(call.job)
	}})
	await s.resource.scratch.set({kind: 'joined', computerId: OTHER, path: '/srv/scratch'})
	const first = await s.gate.hold(proposal(10))
	const {jobId} = await s.external({})
	assert.equal(s.gate.usesScratch(jobId), true)
	await s.gate.finish(first)
	await until(() => s.state(jobId) === 'confirmed')
	const [call] = s.replays()
	assert.equal(s.calls[0].adoptable, null)
	assert.equal(call.preview.verdict, 'approve')
	assert.equal(call.preview.usesScratch, true)
	assert.deepEqual(call.adoptable, {id: jobId, steps: scratchSteps, usesScratch: true})
	assert.equal(call.after, null)
	assert.equal(call.job, jobId)
	assert.equal(call.scratch, true)
})

test('a scratch move adopts although its steps differ from the plain move', async (t) => {
	const move = {guestBytes: 1200, sourceId: HOST, destId: OTHER}
	const offer = {operation: 'guest.move', machineId: OTHER, ...moveClaims(move), scratchProposal: moveWorkClaims({...move, scratch: {kind: 'server'}, needed: true})}
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		call.job = await gate.hold(offer)
		await gate.finish(call.job)
	}})
	await s.resource.scratch.set({kind: 'joined', computerId: OTHER, path: '/srv/scratch'})
	const first = await s.gate.hold(proposal(10))
	const {jobId} = await s.external({})
	assert.equal(s.gate.usesScratch(jobId), true)
	s.world.used = 0
	await s.gate.finish(first)
	await until(() => s.state(jobId) === 'confirmed')
	assert.equal(s.replays()[0].job, jobId)
})

test('secret-bearing input stays in memory and replays whole', async (t) => {
	const inputs = [
		{name: 'a', password: 'hunter2-value'},
		{name: 'b', nested: [{apiToken: 'hunter2-value'}]},
		{name: 'c', env: {A: 'hunter2-value'}},
		{name: 'd', setup: {A: 'hunter2-value'}},
		{name: 'e', userData: 'hunter2-value'},
		{name: 'f', 'user-data': 'hunter2-value'},
		{name: 'g', nixosConfig: 'hunter2-value'},
	]
	const s = await service(t)
	const first = await s.gate.hold(proposal())
	const ids = []
	for (const input of inputs) {
		const {jobId} = await s.external(input)
		ids.push(jobId)
		assert.deepEqual(s.ledger.job(jobId).resume, {procedure: 'machines.create', userId: 'owner', resumable: false})
	}
	assert.equal((await s.text()).includes('hunter2-value'), false)
	await s.gate.finish(first)
	await until(() => s.state(ids.at(-1)) === 'confirmed')
	assert.deepEqual(s.replays().map((call) => call.input), inputs)
	assert.equal((await s.text()).includes('hunter2-value'), false)
})

test('ordinary input with empty optional fields stays resumable', async (t) => {
	const s = await service(t)
	await s.gate.hold(proposal())
	const input = {name: 'web', image: 'debian/12', cpus: 1, memoryMiB: 1024, diskGiB: 8, autostart: false, connector: true, nixosConfig: '', grant: ['network'], folders: [{appId: 'a', id: 'data', path: '/home/a'}], target: 'server', oidc: true, oidcIssuerUrl: 'https://x', destinations: {'folder:/srv': '/mnt'}, notes: 'n', lanIdentity: true, placeId: 'pool'}
	const {jobId} = await s.external(input)
	assert.deepEqual(s.ledger.job(jobId).resume.input, input)
})

test('a secret does not reach the note of a failed replay', async (t) => {
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		if (!ctx.req) throw new Error(`bad value ${input.password}`)
		await gate.hold(proposal())
	}})
	const first = await s.gate.hold(proposal())
	const {jobId} = await s.external({password: 'hunter2-value'})
	await s.gate.finish(first)
	await until(() => s.state(jobId) === 'released')
	assert.match(s.ledger.job(jobId).note, /bad value/)
	assert.equal((await s.text()).includes('hunter2-value'), false)
})

test('the ledger itself refuses to store a descriptor with secrets', async (t) => {
	const s = await service(t)
	const job = await s.ledger.recordQueue(proposal(), 1, {resume: {procedure: 'machines.create', input: {password: 'hunter2-value'}, userId: 'owner'}})
	assert.deepEqual(job.resume, {procedure: 'machines.create', userId: 'owner', resumable: false})
})

test('an identical queued request returns the same job', async (t) => {
	const s = await service(t)
	await s.gate.hold(proposal())
	const [a, b] = await Promise.all([s.external({name: 'a', amount: 600}), s.external({amount: 600, name: 'a'})])
	assert.deepEqual(b, a)
	await assert.rejects(s.external({name: 'a', amount: 600}, 'sam'), /disk is short/)
	await s.gate.release(a.jobId)
	const mine = await s.external({name: 'a', amount: 100})
	const other = await s.external({name: 'a', amount: 100}, 'sam')
	assert.notEqual(other.jobId, mine.jobId)
	const secret = await s.external({password: 'one'})
	assert.equal((await s.external({password: 'one'})).jobId, secret.jobId)
	assert.notEqual((await s.external({password: 'two'})).jobId, secret.jobId)
	assert.equal(s.ledger.unfinished().jobs.length, 5)
})

test('a duplicate that is previewed before its hold returns the same job', async (t) => {
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		const verdict = await gate.preview(proposal(input.amount))
		if (verdict.verdict === 'reject') throw new RpcError('PRECONDITION_FAILED', verdict.reasons.join(' '))
		await gate.finish(await gate.hold(proposal(input.amount)))
	}})
	await s.gate.hold(proposal())
	const answer = await s.external({amount: 600})
	assert.deepEqual(await s.external({amount: 600}), answer)
	assert.equal((await s.gate.preview(proposal(600))).verdict, 'reject')
})

test('internal callers still wait for their turn', async (t) => {
	const s = await service(t)
	const first = await s.gate.hold(proposal())
	let answer = null
	const waiting = s.internal({name: 'a'}).then((value) => (answer = value))
	await until(() => s.ledger.nextQueued())
	assert.equal('resume' in s.ledger.nextQueued(), false)
	await tick(20)
	assert.equal(answer, null)
	await s.gate.finish(first)
	assert.deepEqual(await waiting, {done: true})
})

test('work left behind by a finished call cannot queue through its scope', async (t) => {
	const later = latch()
	let background
	const s = await service(t, {run: async (input, ctx, call, {gate}) => {
		background = later.closed.then(() => gate.hold(proposal()))
		return true
	}})
	assert.equal(await s.external({}), true)
	const first = await s.gate.hold(proposal())
	later.open()
	const queued = await until(() => s.ledger.nextQueued())
	assert.equal('resume' in queued, false)
	await s.gate.finish(first)
	assert.equal(await background, queued.id)
})

test('releasing a queued request drops it', async (t) => {
	const s = await service(t)
	const first = await s.gate.hold(proposal())
	const {jobId} = await s.external({password: 'x'})
	await s.gate.release(jobId)
	const again = await s.external({password: 'x'})
	assert.notEqual(again.jobId, jobId)
	await s.gate.finish(first)
	await until(() => s.state(again.jobId) === 'confirmed')
	assert.equal(s.replays().length, 1)
})

async function seed(root, jobs) {
	await writeFile(join(root, 'data', 'resource-ledger.json'), JSON.stringify({promises: [], jobs: jobs.map((job, index) => ({state: 'queued', stepIndex: 0, queueOrder: index + 1, machineId: HOST, steps: [proposal()], ...job}))}))
}

const resume = (name, extra = {}) => ({procedure: 'machines.create', input: {name}, userId: 'owner', ...extra})

test('a queued request survives a restart and runs once procedures are wired', async (t) => {
	const before = await service(t)
	const first = await before.gate.hold(proposal())
	const kept = await before.external({name: 'kept'})
	const secret = await before.external({name: 'secret', password: 'hunter2'})
	const manual = await before.resource.procedures['resource.commit'].run(proposal())
	await before.ledger.confirm(first)
	const after = await service(t, {root: before.root, serve: false})
	assert.equal(after.state(kept.jobId), 'queued')
	assert.equal(after.state(secret.jobId), 'released')
	assert.ok(after.ledger.job(secret.jobId).note)
	assert.equal(after.state(manual.jobId), 'released')
	assert.equal('note' in after.ledger.job(manual.jobId), false)
	await after.gate.drain()
	assert.equal(after.state(kept.jobId), 'queued')
	await after.start()
	await until(() => after.state(kept.jobId) === 'confirmed')
	assert.deepEqual(after.replays().map((call) => [call.input.name, call.job]), [['kept', kept.jobId]])
})

test('a duplicate after a restart finds the restored job', async (t) => {
	const root = await tempRoot(t)
	await seed(root, [{id: 'stuck', state: 'running', resume: resume('stuck')}, {id: 'kept', resume: resume('kept')}])
	const s = await service(t, {root})
	assert.equal(s.state('stuck'), 'unresolved')
	const answer = await s.external({name: 'kept'})
	assert.equal(answer.queued, true)
	assert.equal(answer.jobId, 'kept')
	assert.ok(answer.reasons[0])
	await s.gate.release('stuck')
	await until(() => s.state('kept') === 'confirmed')
	assert.deepEqual(s.replays().map((call) => call.input.name), ['kept'])
})

test('a stored descriptor for an unknown procedure is released', async (t) => {
	const root = await tempRoot(t)
	await seed(root, [{id: 'odd', resume: resume('x', {procedure: 'machines.list'})}])
	const s = await service(t, {root})
	await until(() => s.state('odd') === 'released')
	assert.ok(s.ledger.job('odd').note)
})

test('startup waits for a joined computer the next job needs', async (t) => {
	const root = await tempRoot(t)
	await seed(root, [{id: 'remote', resume: resume('remote')}])
	const world = {online: false, used: 1000}
	const s = await service(t, {root, world, serve: false})
	void s.start()
	await tick(60)
	await s.gate.drain()
	assert.equal(s.state('remote'), 'queued')
	world.online = true
	await until(() => s.state('remote') === 'confirmed')
})

test('startup gives up waiting after the allowed time', async (t) => {
	const root = await tempRoot(t)
	await seed(root, [{id: 'remote', resume: resume('remote')}, {id: 'local', machineId: 'server', steps: [proposal(1, 'server')], resume: resume('local')}])
	const s = await service(t, {root, world: {online: false, used: 1000}, reconnectWaitMs: 80, run: async (input, ctx, call, {gate}) => {
		call.job = await gate.hold(proposal(1, 'server'))
		await gate.finish(call.job)
	}})
	await until(() => s.state('local') === 'confirmed')
	assert.equal(s.state('remote'), 'released')
})

test('a later restored job also waits for its computer', async (t) => {
	const root = await tempRoot(t)
	await seed(root, [{id: 'local', machineId: 'server', steps: [proposal(1, 'server')], resume: resume('local')}, {id: 'remote', resume: resume('remote')}])
	const world = {online: false, used: 1000}
	const s = await service(t, {root, world, run: async (input, ctx, call, {gate}) => {
		call.job = await gate.hold(proposal(1, input.name === 'local' ? 'server' : HOST))
		await gate.finish(call.job)
	}})
	await until(() => s.state('local') === 'confirmed')
	await tick(40)
	assert.equal(s.state('remote'), 'queued')
	world.online = true
	await until(() => s.state('remote') === 'confirmed')
})

test('closing stops the startup wait', async (t) => {
	const root = await tempRoot(t)
	await seed(root, [{id: 'remote', resume: resume('remote')}])
	const world = {online: false, used: 1000}
	const s = await service(t, {root, world, serve: false})
	void s.start()
	await tick(30)
	s.resource.requests.close()
	world.online = true
	await tick(150)
	assert.equal(s.state('remote'), 'queued')
})

test('a queued move sequence replays as one job on its recorded scratch', async (t) => {
	const s = await service(t, {serve: false})
	await s.resource.scratch.set({kind: 'joined', computerId: OTHER, path: '/srv/scratch'})
	const move = {guestBytes: 1200, sourceId: HOST, destId: OTHER}
	const moved = []
	const machines = {
		movePlan: async (input) => ({kind: 'machine', id: input.id, hostId: input.hostId, mode: 'offline', plainSteps: moveClaims(move).steps, scratchSteps: moveWorkClaims({...move, scratch: {kind: 'server'}, needed: true}).steps}),
		procedures: {'machines.move': {run: async (input, ctx) => {
			moved.push({input: {...input}, flags: internalOf(input), ctx, job: s.ledger.running()?.id})
		}}},
	}
	const sequence = createMoveSequence({machines, containers: {}, resource: s.resource})
	s.procedures['resource.moveSequence'] = {kind: 'mutation', run: (input, ctx) => sequence.run(input, ctx)}
	await s.start()
	const first = await s.gate.hold(proposal(10))
	const answer = await s.external({moves: [{id: 'one', hostId: OTHER}]}, 'owner', 'resource.moveSequence')
	assert.equal(answer.queued, true)
	assert.equal(s.gate.usesScratch(answer.jobId), true)
	s.world.used = 0
	await s.gate.finish(first)
	await until(() => s.state(answer.jobId) === 'confirmed')
	assert.equal(moved.length, 1)
	assert.equal(moved[0].job, answer.jobId)
	assert.equal(moved[0].flags.useScratch, true)
	assert.equal(s.ledger.snapshot().jobs.length, 2)
})

async function sequenceService(t, world) {
	const s = await service(t, {serve: false})
	const moved = []
	const machines = {
		movePlan: async (input) => ({kind: 'machine', id: input.id, hostId: input.hostId, mode: 'offline', plainSteps: world.steps, scratchSteps: []}),
		procedures: {'machines.move': {run: async () => {
			moved.push(s.ledger.running()?.id)
		}}},
	}
	const sequence = createMoveSequence({machines, containers: {}, resource: s.resource})
	s.procedures['resource.moveSequence'] = {kind: 'mutation', run: (input, ctx) => sequence.run(input, ctx)}
	await s.start()
	return {...s, moved, ask: () => s.external({moves: [{id: 'one', hostId: OTHER}]}, 'owner', 'resource.moveSequence')}
}

test('a duplicate move sequence returns the same job', async (t) => {
	const s = await sequenceService(t, {steps: [proposal(600, HOST, 'guest.move.copy')]})
	await s.gate.hold(proposal())
	const answer = await s.ask()
	assert.equal(answer.queued, true)
	assert.deepEqual(await s.ask(), answer)
})

test('a move sequence whose steps changed is checked again instead of adopting', async (t) => {
	const world = {steps: [proposal(100, HOST, 'guest.move.copy'), proposal(100, OTHER, 'guest.move.write')]}
	const s = await sequenceService(t, world)
	const first = await s.gate.hold(proposal())
	const {jobId} = await s.ask()
	world.steps = [proposal(100, HOST, 'guest.move.copy'), proposal(100, HOST, 'guest.move.write')]
	await s.gate.finish(first)
	await until(() => s.moved.length && !s.ledger.running())
	assert.equal(s.state(jobId), 'released')
	assert.notEqual(s.moved[0], jobId)
	assert.equal(s.ledger.job(s.moved[0]).steps[1].machineId, HOST)
})

test('a wrapped call inside another keeps the outer request', async (t) => {
	let s
	s = await service(t, {extra: {'resource.moveSequence': {kind: 'mutation', run: (input, ctx) => s.procedures['machines.create'].run({inner: true}, ctx)}}})
	await s.gate.hold(proposal())
	const {jobId} = await s.external({outer: true}, 'owner', 'resource.moveSequence')
	assert.deepEqual(s.ledger.job(jobId).resume, {procedure: 'resource.moveSequence', input: {outer: true}, userId: 'owner'})
})

test('omarchyd answers a queued mutation at once and resumes it after a restart', async (t) => {
	const root = await tempRoot(t)
	const data = join(root, 'data')
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const started = []
	const boot = async () => {
		const d = await startOmarchyd({
			port: 0,
			dataDir: data,
			home: root,
			machineOptions: {run: async () => ''},
			containerOptions: {
				run: async (args) => {
					if (args[0] === 'list') return '[]'
					if (args[0] === 'info' || args[0] === 'query') return JSON.stringify({environment: {server_version: '6.8'}})
					return ''
				},
				connector: {
					list: async () => [{id: HOST, name: 'box', online: true, allowed: {containers: true}, on: {containers: true}, metrics: {disks: [{mount: '/', total: 100 * 1024 ** 3, used: 0}], mem: {total: 16 * 1024 ** 3, used: 0}}}],
					call: async (_id, verb, args) => {
						if (verb === 'lxc-list') return JSON.stringify([{name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}])
						if (verb === 'lxc-status') return JSON.stringify({available: true})
						if (verb === 'lxc-start') started.push(args.name)
						return JSON.stringify({ok: true})
					},
				},
			},
		})
		const {accessToken} = await d.accounts.loginNativeFor('owner', 't')
		const call = async (path, input) => {
			const init = {headers: {authorization: `Bearer ${accessToken}`}}
			if (input !== undefined) Object.assign(init, {method: 'POST', body: JSON.stringify(input)})
			const body = await (await fetch(`${d.url}/trpc/${path}`, init)).json()
			if (body.error) throw new Error(body.error.message)
			return body.result.data
		}
		return {d, call}
	}
	const one = await boot()
	let queued
	try {
		const ahead = await one.call('resource.commit', proposal(1))
		const now = await one.call('containers.start', {name: 'web', hostId: HOST})
		assert.equal(now.queued, true)
		await one.call('resource.release', {jobId: ahead.jobId})
		await until(() => started.length === 1)
		await until(async () => (await one.call('resource.jobs')).find((job) => job.id === now.jobId)?.state === 'confirmed')
		await one.call('resource.commit', proposal(1))
		queued = await one.call('containers.start', {name: 'web', hostId: HOST})
		assert.equal(queued.queued, true)
	} finally {
		await one.d.close()
	}
	const file = join(data, 'resource-ledger.json')
	const stored = JSON.parse(await readFile(file, 'utf8'))
	await writeFile(file, JSON.stringify({promises: [], jobs: stored.jobs.filter((job) => job.id === queued.jobId)}))
	const two = await boot()
	try {
		await until(() => started.length === 2)
		await until(async () => (await two.call('resource.jobs')).find((job) => job.id === queued.jobId)?.state === 'confirmed')
	} finally {
		await two.d.close()
	}
})
