import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import WebSocket from 'ws'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {cleanMetrics, createConnector} from '../omarchyd/connector.mjs'
import {moveClaims, moveWorkClaims} from '../omarchyd/resource/claims.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const HOST = 'abc123abc123'
const OTHER = 'def456def456'
const THIRD = 'aaa111aaa111'
const NAS = {kind: 'nas', host: 'nas.local', share: 'scratch', folder: 'work', username: 'owner', password: 'scratch-secret'}
const SUMMARY = '\t\t1000 blocks of size 4096. 500 blocks available\n'

const disk = (amount, at) => ({resource: 'disk', amount, ...(at ? {at} : {})})
const step = (machineId, ...list) => ({operation: 'vm.create', machineId, claims: list, releases: []})
const metrics = (extra = {}) => ({disks: [{mount: '/', total: 2000, used: 1000, ...extra}], mem: {total: 2000, used: 1000}})
const reading = (free, pool) => ({capacity: 2000, free, pool})
const fresh = (extra = {}) => ({memory: {capacity: 4000, free: 3000}, disk: reading(1500, '/dev/root'), roles: {vms: reading(400, '/dev/vm'), containers: reading(1500, '/dev/root')}, ...extra})

async function until(check) {
	const end = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

async function service(t, {answer = () => fresh(), wired = true, ...options} = {}) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'resource-fresh-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const dataDir = join(root, 'data')
	await mkdir(dataDir)
	await mkdir(join(root, 'scratch'))
	await mkdir(join(root, 'pool'))
	await writeFile(join(dataDir, 'resource-buffers.json'), JSON.stringify({disk: {fixed: 100}, memory: {fixed: 100}}))
	const world = {agents: [HOST, OTHER, THIRD].map((id) => ({id, online: true, metrics: metrics()})), calls: [], smb: []}
	const resource = await createResourceService({
		dataDir,
		home: root,
		unmountNas: async () => {},
		listAgents: async () => world.agents,
		runSmb: async (_cmd, args) => {
			world.smb.push(args.at(-1))
			return SUMMARY
		},
		readMounts: async () => `/dev/root / ext4 rw 0 0\n/dev/pool ${join(root, 'pool')} ext4 rw 0 0\n`,
		...(wired ? {callAgent: async (id, name, args, timeout) => {
			world.calls.push({id, name, args, timeout})
			return answer(id, args)
		}} : {}),
		...options,
	})
	t.after(() => resource.requests.close())
	const asked = () => world.calls.splice(0).map((call) => call.id).sort()
	const row = (id) => resource.facts.snapshot().machines[id]
	return {root, dataDir, world, resource, gate: resource.gate, asked, row, call: async (name, input) => resource.procedures[name].run(input)}
}

test('commit and drain ask the connector for fresh facts', async (t) => {
	let free = 1500
	const s = await service(t, {answer: () => fresh({disk: reading(free, '/dev/root')})})
	const first = await s.gate.hold(step(HOST, disk(1200)))
	assert.deepEqual(s.world.calls.map((c) => [c.id, c.name, c.args]), [[HOST, 'resource-facts', {}]])
	assert.ok(s.world.calls[0].timeout <= 15000)
	assert.deepEqual(s.row(HOST).resources, {disk: reading(1500, `${HOST}:/dev/root`), memory: {capacity: 4000, free: 3000}})
	const waiting = s.gate.hold(step(HOST, disk(100)))
	const failed = assert.rejects(waiting, /disk is short/)
	await until(() => s.resource.ledger.nextQueued())
	s.asked()
	free = 150
	await s.gate.finish(first)
	await failed
	assert.deepEqual(s.asked(), [HOST])
})

test('a role reads its own disk and an unknown location falls back to the default', async (t) => {
	const s = await service(t)
	assert.match((await s.resource.evaluate(step(HOST, disk(500, 'vms')))).reasons[0], /disk is short/)
	assert.equal(s.row(HOST).pools.vms.pool, `${HOST}:/dev/vm`)
	assert.equal((await s.resource.evaluate(step(HOST, disk(500, 'apps')))).verdict, 'approve')
	assert.deepEqual(s.row(HOST).pools.apps, s.row(HOST).resources.disk)
	assert.match((await s.resource.evaluate(step(HOST, disk(800), disk(800, 'containers')))).reasons[0], /disk is short/)
	const id = await s.gate.hold(step(HOST, disk(100, 'vms')))
	assert.deepEqual(s.resource.ledger.snapshot().promises, [{jobId: id, machineId: HOST, resource: 'disk', amount: 100, at: 'vms', pool: `${HOST}:/dev/vm`}])
})

test('a role whose disk did not answer is missing', async (t) => {
	const s = await service(t, {answer: () => fresh({roles: {vms: null}})})
	assert.match((await s.resource.evaluate(step(HOST, disk(1, 'vms')))).reasons[0], /disk is missing/)
})

for (const [label, answer] of [
	['an older connector', () => { throw new Error('Unknown action') }],
	['an older connector without manage', () => { throw new Error('This computer doesn’t allow managing') }],
	['a connector that answers something else', () => true],
]) {
	test(`${label} falls back to metrics`, async (t) => {
		const s = await service(t, {answer})
		assert.equal((await s.resource.evaluate(step(HOST, disk(800, 'vms')))).verdict, 'approve')
		assert.deepEqual(s.row(HOST).resources.disk, reading(1000, `${HOST}:/`))
		assert.deepEqual(s.row(HOST).pools.vms, s.row(HOST).resources.disk)
	})
}

test('without a connector call metrics are used and free is preferred', async (t) => {
	const s = await service(t, {wired: false})
	s.world.agents[0].metrics = metrics({free: 600})
	await s.resource.evaluate(step(HOST, disk(1, 'vms')))
	assert.equal(s.row(HOST).resources.disk.free, 600)
	assert.equal(s.row(HOST).pools.vms.free, 600)
	assert.deepEqual(cleanMetrics(metrics({free: 600})).disks, [{mount: '/', total: 2000, used: 1000, free: 600}])
	assert.deepEqual(cleanMetrics(metrics()).disks, [{mount: '/', total: 2000, used: 1000}])
})

test('a connector that fails to answer leaves facts suspect', async (t) => {
	let fail = false
	const s = await service(t, {answer: () => {
		if (fail) throw new Error('The computer went offline')
		return fresh()
	}})
	await s.resource.evaluate(step(HOST, disk(1)))
	fail = true
	assert.match((await s.resource.evaluate(step(HOST, disk(1)))).reasons[0], /suspect/)
})

test('fallback metrics must come from the current session', async (t) => {
	let current = null
	const s = await service(t, {answer: () => { throw new Error('Unknown action') }, sessionMetrics: async () => current})
	assert.match((await s.resource.evaluate(step(HOST, disk(1)))).reasons[0], /missing/)
	current = metrics({free: 700})
	assert.equal((await s.resource.evaluate(step(HOST, disk(1)))).verdict, 'approve')
	assert.equal(s.row(HOST).resources.disk.free, 700)
	current = null
	assert.match((await s.resource.evaluate(step(HOST, disk(1)))).reasons[0], /suspect/)
	await s.resource.scratch.set({kind: 'joined', computerId: HOST, path: '/srv/scratch'})
	await s.resource.facts.scanAll()
	assert.equal(s.row('scratch').state, 'missing')
})

const KEY = 'k'.repeat(43)

async function pairAgent(dataDir, extra = {}) {
	const keyHash = createHash('sha256').update(KEY).digest('hex')
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: [{id: HOST, name: 'box', keyHash, allowed: {}, on: {}, enrolledAt: 1, lastSeen: null, info: {hostname: 'box'}, ...extra}]}))
}

test('omarchyd asks its own connector for fresh facts and then for session metrics', async (t) => {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-wired-'))
	const dataDir = join(root, 'data')
	const accounts = await openAccounts(dataDir)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	await pairAgent(dataDir, {metrics: metrics()})
	const d = await startOmarchyd({port: 0, dataDir, home: root, machineOptions: {run: async () => ''}, containerOptions: {run: async () => '[]'}, updaterOptions: {autoCheck: false}})
	const ws = new WebSocket(`${d.url.replace('http', 'ws')}/connector/ws`, {headers: {authorization: `Bearer ${HOST}:${KEY}`}})
	t.after(async () => {
		await d.close()
		ws.terminate()
		await rm(root, {recursive: true, force: true})
	})
	let old = false
	ws.on('message', (raw) => {
		const msg = JSON.parse(String(raw))
		if (msg.op === 'watch' && old) ws.send(JSON.stringify({op: 'metrics', metrics: metrics({free: 700})}))
		if (msg.op !== 'call') return
		if (msg.name === 'resource-facts' && !old) ws.send(JSON.stringify({op: 'result', id: msg.id, ok: true, data: fresh()}))
		else ws.send(JSON.stringify({op: 'result', id: msg.id, ok: false, error: 'Unknown action'}))
	})
	await new Promise((resolve, reject) => {
		ws.once('open', resolve)
		ws.once('error', reject)
	})
	const {accessToken} = await d.accounts.loginNativeFor('owner', 't')
	const read = async () => (await (await fetch(`${d.url}/trpc/resource.facts`, {headers: {authorization: `Bearer ${accessToken}`}})).json()).result.data.machines[HOST]
	assert.deepEqual((await read()).resources.disk, reading(1500, `${HOST}:/dev/root`))
	old = true
	assert.deepEqual((await read()).resources.disk, reading(700, `${HOST}:/`))
})

test('the connector forgets session metrics on reconnect', async (t) => {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-session-'))
	const id = HOST
	const key = KEY
	await pairAgent(root)
	const c = createConnector({dataDir: root, tlsDir: root})
	const sockets = []
	const server = http.createServer()
	server.on('upgrade', (req, socket, head) => c.upgradeAgent(req, socket, head))
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	t.after(async () => {
		c.close()
		for (const ws of sockets) ws.terminate()
		await new Promise((resolve) => server.close(resolve))
		await rm(root, {recursive: true, force: true})
	})
	const connect = async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/connector/ws`, {headers: {authorization: `Bearer ${id}:${key}`}})
		sockets.push(ws)
		await new Promise((resolve, reject) => {
			ws.once('open', resolve)
			ws.once('error', reject)
		})
		return ws
	}
	const one = await connect()
	one.send(JSON.stringify({op: 'metrics', metrics: metrics({free: 900})}))
	assert.equal((await c.sessionMetrics(id, 2000)).disks[0].free, 900)
	one.close()
	await until(async () => !(await c.procedures['swarm.list'].run())[0].online)
	assert.equal(await c.sessionMetrics(id, 10), null)
	const two = await connect()
	assert.ok((await c.procedures['swarm.list'].run())[0].metrics)
	assert.equal(await c.sessionMetrics(id, 20), null)
	let asked = 0
	two.on('message', (raw) => {
		if (JSON.parse(String(raw)).op === 'watch') two.send(JSON.stringify({op: 'metrics', metrics: asked++ ? metrics({free: 300}) : {disks: [], mem: {}}}))
	})
	assert.equal((await c.sessionMetrics(id, 2000)).disks[0].free, 300)
})

test('scratch on a joined computer is read from its folder', async (t) => {
	const s = await service(t, {answer: (_id, args) => (args.folder ? {disk: reading(1500, '/dev/vm')} : fresh())})
	await s.resource.scratch.set({kind: 'joined', computerId: HOST, path: '/srv/scratch'})
	const move = {guestBytes: 600, sourceId: HOST, destId: OTHER, sourceAt: 'vms', destAt: 'apps'}
	const offer = {...moveClaims(move), scratchProposal: moveWorkClaims({...move, scratch: {kind: 'joined'}, needed: true})}
	const verdict = await s.gate.preview(offer)
	assert.equal(verdict.verdict, 'reject')
	assert.equal(s.row('scratch').resources.disk.pool, `${HOST}:/dev/vm`)
	assert.equal(s.world.calls.find((c) => c.args.folder).args.folder, '/srv/scratch')
	await s.resource.scratch.set({kind: 'joined', computerId: THIRD, path: '/srv/scratch'})
	assert.equal((await s.gate.preview(offer)).usesScratch, true)
})

test('a refused scratch folder on a joined computer is missing', async (t) => {
	let gone = false
	const s = await service(t, {answer: (_id, args) => {
		if (args.folder && gone) throw new Error('That scratch folder isn’t there.')
		return fresh()
	}})
	await s.resource.scratch.set({kind: 'joined', computerId: HOST, path: '/srv/scratch'})
	gone = true
	await s.resource.facts.scanAll()
	assert.equal(s.row('scratch').state, 'missing')
})

test('server scratch shares the pool id of the server disk it is on', async (t) => {
	const s = await service(t)
	await s.resource.scratch.set({kind: 'server', path: join(s.root, 'scratch')})
	const plain = step('server', disk(Number.MAX_SAFE_INTEGER))
	const offer = {...plain, scratchProposal: {steps: [step('scratch', disk(10)), step('server', disk(1))]}}
	assert.equal((await s.gate.preview(offer)).verdict, 'reject')
	assert.equal(s.row('scratch').resources.disk.pool, 'server:/dev/root')
	await s.resource.scratch.set({kind: 'server', path: join(s.root, 'pool')})
	assert.equal((await s.gate.preview(offer)).usesScratch, true)
	assert.equal(s.row('scratch').resources.disk.pool, 'server:/dev/pool')
})

test('each check scans only the machines it needs, once', async (t) => {
	const s = await service(t)
	await s.resource.scratch.set(NAS)
	await s.gate.preview(step(HOST, disk(1)))
	assert.deepEqual(s.asked(), [HOST])
	await s.call('resource.evaluate', step(HOST, disk(1)))
	assert.deepEqual(s.asked(), [HOST])
	assert.equal(s.row('server'), undefined)
	const first = await s.gate.hold({steps: [step(HOST, disk(1)), step(HOST, disk(1))]})
	assert.deepEqual(s.asked(), [HOST])
	await s.resource.commit.finishStep(first)
	assert.deepEqual(s.asked(), [HOST])
	await s.call('resource.commit', step(OTHER, disk(1)))
	assert.deepEqual(s.asked(), [HOST, OTHER])
	await s.resource.ledger.release(s.resource.ledger.nextQueued().id)
	const waiting = s.gate.hold(step(THIRD, disk(1)))
	await until(() => s.resource.ledger.nextQueued())
	assert.deepEqual(s.asked(), [THIRD, HOST])
	await s.gate.finish(first)
	await waiting
	assert.deepEqual(s.asked(), [THIRD])
	assert.deepEqual(s.world.smb, [])
	await s.call('resource.facts')
	assert.deepEqual(s.asked(), [THIRD, HOST, OTHER].sort())
	assert.equal(s.row('server').state, 'current')
	assert.equal(s.world.smb.length, 1)
})

test('a hold that turns to scratch scans each machine once', async (t) => {
	const s = await service(t)
	await s.resource.scratch.set({kind: 'joined', computerId: THIRD, path: '/srv/scratch'})
	s.asked()
	const move = {guestBytes: 600, sourceId: HOST, destId: OTHER, sourceAt: 'vms', destAt: 'apps'}
	const id = await s.gate.hold({...moveClaims(move), scratchProposal: moveWorkClaims({...move, scratch: {kind: 'joined'}, needed: true})})
	assert.equal(s.gate.usesScratch(id), true)
	assert.deepEqual(s.asked(), [THIRD, HOST, OTHER].sort())
})

test('a scoped scan reads only the named locations', async (t) => {
	const s = await service(t)
	const pool = join(s.root, 'pool')
	const other = join(s.root, 'scratch')
	await s.resource.evaluate(step('server', disk(1, pool)))
	assert.deepEqual(Object.keys(s.row('server').pools), [pool])
	assert.equal(s.row('server').pools[pool].pool, 'server:/dev/pool')
	await s.gate.hold(step('server', disk(1, pool)))
	await s.resource.evaluate(step('server', disk(1, other)))
	assert.deepEqual(Object.keys(s.row('server').pools).sort(), [pool, other].sort())
	assert.equal((await s.call('resource.facts')).machines.server.pools[pool].pool, 'server:/dev/pool')
})

test('scoped scans keep leave and rejoin marking', async (t) => {
	let during = null
	const s = await service(t, {answer: (id) => {
		during?.(id)
		return fresh()
	}})
	await s.call('resource.facts')
	s.world.agents[0].online = false
	s.world.agents[1].online = false
	assert.match((await s.resource.evaluate(step(HOST, disk(1)))).reasons[0], /suspect/)
	assert.equal(s.row(OTHER).state, 'suspect')
	assert.equal(s.row(THIRD).state, 'current')
	s.world.agents[0].online = true
	let seen = null
	during = (id) => {
		seen = s.row(id).state
	}
	assert.equal((await s.resource.evaluate(step(HOST, disk(1)))).verdict, 'approve')
	assert.equal(seen, 'suspect')
	assert.equal(s.row(HOST).state, 'current')
	s.world.agents.splice(2, 1)
	during = null
	assert.match((await s.resource.evaluate(step(THIRD, disk(1)))).reasons[0], /suspect/)
	assert.match((await s.resource.evaluate(step('nobody', disk(1)))).reasons[0], /missing/)
	assert.equal(s.row('nobody'), undefined)
})

test('a restored job waits for a computer named only in its input', async (t) => {
	const s = await service(t, {reconnectWaitMs: 3000})
	await writeFile(join(s.dataDir, 'resource-ledger.json'), JSON.stringify({promises: [], jobs: [{id: 'kept', state: 'queued', stepIndex: 0, queueOrder: 1, machineId: HOST, steps: [step(HOST, disk(1, 'vms'))], resume: {procedure: 'machines.create', input: {hostId: OTHER}, userId: 'owner'}}]}))
	const again = await createResourceService({dataDir: s.dataDir, home: s.root, unmountNas: async () => {}, listAgents: async () => s.world.agents, reconnectWaitMs: 3000})
	t.after(() => again.requests.close())
	await again.requests.serve({'machines.create': {kind: 'mutation', run: async () => again.gate.finish(await again.gate.hold(step(HOST, disk(1, 'vms'))))}}, (userId) => ({userId}))
	await until(() => again.ledger.job('kept').state === 'confirmed')
})

test('owner proposals accept only valid locations', async (t) => {
	const s = await service(t)
	const bad = [
		step('server', disk(1, 'relative')),
		step('server', disk(1, 'vms')),
		step('server', disk(1, '/a\0b')),
		step('server', disk(1, `/${'a'.repeat(5000)}`)),
		step('server', {resource: 'disk', amount: 1, at: 7}),
		step('server', {resource: 'memory', amount: 1, at: '/tmp'}),
		step(HOST, disk(1, '/srv')),
		step(HOST, disk(1, 'games')),
		step('scratch', disk(1, '/tmp')),
		{...step(HOST), releases: [disk(1, 'games')]},
		{steps: [step(HOST, disk(1)), step('server', disk(1, 'nope'))]},
		step('server', ...Array.from({length: 40}, (_, i) => disk(1, `/srv/${i}`))),
	]
	for (const name of ['resource.evaluate', 'resource.commit']) {
		for (const input of bad) await assert.rejects(s.call(name, input), {code: 'BAD_REQUEST'}, JSON.stringify(input).slice(0, 120))
	}
	assert.deepEqual(s.asked(), [])
	assert.equal((await s.call('resource.evaluate', step('server', disk(1, join(s.root, 'pool', 'new'))))).verdict, 'approve')
	const many = step('server', ...Array.from({length: 40}, () => disk(1, s.root)))
	assert.equal((await s.call('resource.evaluate', many)).verdict, 'approve')
	assert.equal((await s.call('resource.commit', step(HOST, disk(1, 'vms')))).verdict, 'approve')
})

test('NAS scratch is measured with ls, or with statfs when mounted', async (t) => {
	const s = await service(t)
	await s.resource.scratch.set(NAS)
	await s.resource.facts.scanAll()
	assert.deepEqual(s.world.smb, ['ls'])
	assert.deepEqual(s.row('scratch').resources.disk, {capacity: 1000 * 4096, free: 500 * 4096, pool: 'nas:nas.local/scratch'})

	let source = '//nas.local/scratch'
	const m = await service(t, {nasMount: {mountpoint: os.tmpdir(), mountedSource: async () => source}})
	await m.resource.scratch.set(NAS)
	await m.resource.facts.scanAll()
	assert.deepEqual(m.world.smb, [])
	assert.ok(m.row('scratch').resources.disk.capacity > 1000 * 4096)
	assert.equal(m.row('scratch').resources.disk.pool, 'nas:nas.local/scratch')
	source = '//nas.local/other'
	await m.resource.facts.scanAll()
	assert.deepEqual(m.world.smb, ['ls'])
})
