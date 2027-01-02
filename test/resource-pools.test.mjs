import assert from 'node:assert/strict'
import {mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import * as claims from '../omarchyd/resource/claims.mjs'
import {createCommit} from '../omarchyd/resource/commit.mjs'
import * as evaluator from '../omarchyd/resource/evaluate.mjs'
import * as factsApi from '../omarchyd/resource/facts.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'
import {createMoveSequence} from '../omarchyd/resource/move-sequence.mjs'
import {chooseSequence} from '../omarchyd/resource/sequence.mjs'

const {evaluate} = evaluator
const buffers = {disk: {fixed: 10}, memory: {fixed: 10}}
const empty = {promises: [], jobs: []}

const disk = (amount, at) => ({resource: 'disk', amount, ...(at ? {at} : {})})
const reading = (free, pool, capacity = 1000) => ({capacity, free, pool})
const step = (machineId, list, releases = [], operation = 'vm.create') => ({operation, machineId, claims: list, releases})

function machine(id, main, pools = {}) {
	return {id, state: 'current', resources: {disk: main, memory: {capacity: 1000, free: 900}}, pools}
}

function factsOf(...rows) {
	return {revision: 1, machines: Object.fromEntries(rows.map((row) => [row.id, row]))}
}

async function tempRoot(t) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'resource-pools-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	return root
}

async function ledgerIn(t) {
	const ledger = createLedger({file: join(await tempRoot(t), 'ledger.json')})
	await ledger.load()
	return ledger
}

test('a pool key follows the mount table rule', () => {
	const mounts = factsApi.parseMounts([
		'/dev/sda2 / ext4 rw 0 0',
		'tank/home /home zfs rw 0 0',
		'tank/vm /srv/vm zfs rw 0 0',
		'/dev/sdb1 /mnt/my\\040disk btrfs rw 0 0',
		'/dev/sdb1 /mnt/again btrfs rw 0 0',
		'/dev/sdc1 /mnt/my\\040disk2 ext4 rw 0 0',
	].join('\n'))
	const key = (path) => factsApi.poolKey(factsApi.mountFor(mounts, path))
	assert.equal(key('/var/lib'), '/dev/sda2')
	assert.equal(key('/home/me'), 'tank')
	assert.equal(key('/srv/vm/a'), 'tank')
	assert.equal(key('/homework'), '/dev/sda2')
	assert.equal(key('/mnt/my disk/x'), '/dev/sdb1')
	assert.equal(key('/mnt/again'), '/dev/sdb1')
	assert.equal(key('/mnt/my disk2'), '/dev/sdc1')
	const overlay = factsApi.parseMounts('overlay / overlay rw,lowerdir=/l,upperdir=/u 0 0')
	assert.equal(factsApi.poolKey(factsApi.mountFor(overlay, '/x')), 'overlay:/')
	const stacked = factsApi.parseMounts('/dev/a / ext4 rw 0 0\nsystemd-1 /mnt autofs rw 0 0\n/dev/b /mnt ext4 rw 0 0')
	assert.equal(factsApi.poolKey(factsApi.mountFor(stacked, '/mnt/x')), '/dev/b')
	assert.equal(factsApi.mountFor([], '/x'), null)
})

test('local readings carry a pool id and measure the nearest existing folder', async (t) => {
	const root = await tempRoot(t)
	await mkdir(join(root, 'pool'))
	await symlink(join(root, 'pool'), join(root, 'link'))
	const mounts = `/dev/root / ext4 rw 0 0\n/dev/pool ${join(root, 'pool')} ext4 rw 0 0\n`
	const deep = join(root, 'link', 'not', 'yet')
	const raw = await factsApi.readLocalFacts(root, {locations: [deep, join(root, 'other')], readMounts: async () => mounts, readQuota: async () => ''})
	assert.equal(raw.disk.pool, 'server:/dev/root')
	assert.equal(raw.pools[deep].pool, 'server:/dev/pool')
	assert.ok(raw.pools[deep].capacity > 0)
	assert.equal(raw.pools[join(root, 'other')].pool, 'server:/dev/root')
	const bare = await factsApi.readLocalFacts(root, {readMounts: async () => '', readQuota: async () => ''})
	assert.equal(bare.disk.pool, `server:${(await stat(root)).dev}`)
	const real = await factsApi.readLocalFacts(root)
	assert.match(real.disk.pool, /^server:.+/)
})

test('facts keep extra readings per location', async () => {
	const seen = []
	const facts = factsApi.createFacts({
		readLocal: async (locations) => {
			seen.push(locations)
			return {disk: reading(500, 'server:a'), memory: null, pools: Object.fromEntries((locations ?? []).map((at) => [at, at === '/gone' ? null : reading(300, 'server:b')]))}
		},
	})
	await facts.scan('server', ['/b', '/gone'])
	const row = facts.snapshot().machines.server
	assert.deepEqual(seen, [['/b', '/gone']])
	assert.deepEqual(row.pools['/b'], reading(300, 'server:b'))
	assert.equal(row.pools['/gone'] ?? null, null)
	row.pools['/b'].free = 1
	assert.equal(facts.snapshot().machines.server.pools['/b'].free, 300)
})

const QUOTA = `Disk quotas for user chris (uid 1000):
     Filesystem  blocks   quota   limit   grace   files   quota   limit   grace
      /dev/sda1     100     200     300              10       0       0
      /dev/sdb1    1500*   1000    2000   6days      12*     10      20   6days
/dev/mapper/vg-very-long-name
                    400       0     800               5       0       0
      /dev/sdc1     400       0       0               5     100     200
`

test('quota parsing picks the matching row', () => {
	const parse = (where, text = QUOTA) => factsApi.parseQuota(text, where)
	assert.deepEqual(parse({device: '/dev/sda1', mount: '/'}), {used: 100 * 1024, limit: 200 * 1024})
	assert.deepEqual(parse({device: '/dev/sdb1', mount: '/b'}), {used: 1500 * 1024, limit: 1000 * 1024})
	assert.deepEqual(parse({device: '/dev/mapper/vg-very-long-name', mount: '/c'}), {used: 400 * 1024, limit: 800 * 1024})
	assert.equal(parse({device: '/dev/sdc1', mount: '/d'}), null)
	assert.equal(parse({device: '/dev/sdz1', mount: '/z'}), null)
	assert.equal(parse({device: '/dev/sda', mount: '/z'}), null)
	assert.deepEqual(parse({device: '/dev/x', mount: '/home'}, '  /home   50  100  200   1 0 0\n'), {used: 50 * 1024, limit: 100 * 1024})
	assert.equal(parse({device: '/dev/sda1', mount: '/'}, 'Disk quotas for user chris (uid 1000): none\n'), null)
})

test('a local reading applies only the quota of its own filesystem', async (t) => {
	const root = await tempRoot(t)
	const readMounts = async () => '/dev/sda1 / ext4 rw 0 0\n'
	const raw = await factsApi.readLocalFacts(root, {readMounts, readQuota: async () => QUOTA})
	assert.equal(raw.disk.capacity, 200 * 1024)
	assert.equal(raw.disk.free, 100 * 1024)
	assert.equal(raw.disk.pool, 'server:/dev/sda1')
	const other = await factsApi.readLocalFacts(root, {readMounts: async () => '/dev/sdz / ext4 rw 0 0\n', readQuota: async () => QUOTA})
	assert.ok(other.disk.capacity > 200 * 1024)
})

test('quota output is read even when quota exits with an error for an over-quota user', async (t) => {
	const root = await tempRoot(t)
	await writeFile(join(root, 'quota'), '#!/bin/sh\necho "/dev/sda1 150* 100 200 6days 1 0 0"\nexit 1\n', {mode: 0o755})
	const before = process.env.PATH
	process.env.PATH = `${root}:${before}`
	try {
		const raw = await factsApi.readLocalFacts(root, {readMounts: async () => '/dev/sda1 / ext4 rw 0 0\n'})
		assert.equal(raw.disk.capacity, 100 * 1024)
		assert.equal(raw.disk.free, 0)
	} finally {
		process.env.PATH = before
	}
})

const shared = () => factsOf(machine('server', reading(500, 'server:a'), {'/a2': reading(500, 'server:a'), '/b': reading(300, 'server:b'), '/b2': reading(300, 'server:b')}))

test('a claim is judged on the reading of its location', () => {
	assert.equal(evaluate(step('server', [disk(400)]), shared(), empty, buffers).verdict, 'approve')
	assert.match(evaluate(step('server', [disk(400, '/b')]), shared(), empty, buffers).reasons[0], /disk is short/)
	assert.match(evaluate(step('server', [disk(1, '/nowhere')]), shared(), empty, buffers).reasons[0], /disk is missing/)
	assert.match(evaluate(step('server', [disk(1, 'constructor')]), shared(), empty, buffers).reasons[0], /disk is missing/)
})

test('claims on the same pool share one balance', () => {
	const verdict = (list) => evaluate(step('server', list), shared(), empty, buffers).verdict
	assert.equal(verdict([disk(200, '/b'), disk(200, '/b2')]), 'reject')
	assert.equal(verdict([disk(300), disk(300, '/a2')]), 'reject')
	assert.equal(verdict([disk(400), disk(250, '/b')]), 'approve')
	const steps = [step('server', [], [disk(200, '/b2')]), step('server', [disk(400, '/b')])]
	assert.equal(evaluate({steps}, shared(), empty, buffers).verdict, 'approve')
	const elsewhere = [step('server', [], [disk(200)]), step('server', [disk(400, '/b')])]
	assert.equal(evaluate({steps: elsewhere}, shared(), empty, buffers).verdict, 'reject')
})

test('jobs ahead and promises count only against their own pool', () => {
	const ahead = (at) => ({promises: [], jobs: [{id: 'j', state: 'running', stepIndex: 0, steps: [step('server', [disk(200, at)])]}]})
	assert.equal(evaluate(step('server', [disk(200, '/b')]), shared(), ahead('/b2'), buffers).verdict, 'reject')
	assert.equal(evaluate(step('server', [disk(200, '/b')]), shared(), ahead(), buffers).verdict, 'queue')
	const stuck = (promise) => ({promises: [{jobId: 'j', machineId: 'server', resource: 'disk', amount: 200, ...promise}], jobs: [{id: 'j', state: 'unresolved', steps: []}]})
	assert.equal(evaluate(step('server', [disk(200, '/b')]), shared(), stuck({at: '/b2', pool: 'server:b'}), buffers).verdict, 'reject')
	assert.equal(evaluate(step('server', [disk(200, '/b')]), shared(), stuck({pool: 'server:a'}), buffers).verdict, 'queue')
	assert.equal(evaluate(step('server', [disk(400, '/a2')]), shared(), stuck({}), buffers).verdict, 'reject')
	assert.equal(evaluate(step('server', [disk(200, '/b')]), shared(), stuck({}), buffers).verdict, 'queue')
	const lone = {promises: [{jobId: 'j', machineId: 'server', resource: 'disk', amount: 200, at: '/b2', pool: 'server:b'}], jobs: []}
	assert.equal(evaluate(step('server', [disk(200, '/b')]), shared(), lone, buffers).verdict, 'reject')
})

test('promises keep the location and pool of each claim', async (t) => {
	const ledger = await ledgerIn(t)
	const commit = createCommit({ledger, facts: async () => shared(), buffers})
	const {jobId} = await commit({steps: [step('server', [disk(10, '/b'), {resource: 'memory', amount: 5}]), step('server', [disk(20)])]})
	assert.deepEqual(ledger.snapshot().promises, [
		{jobId, machineId: 'server', resource: 'disk', amount: 10, at: '/b', pool: 'server:b'},
		{jobId, machineId: 'server', resource: 'memory', amount: 5},
	])
	await commit.finishStep(jobId)
	assert.deepEqual(ledger.snapshot().promises, [{jobId, machineId: 'server', resource: 'disk', amount: 20, pool: 'server:a'}])
	const queued = await ledger.recordQueue(step('server', [disk(7, '/b')]), 1)
	await ledger.markRunning(queued.id, {facts: shared()})
	assert.deepEqual(ledger.snapshot().promises.at(-1), {jobId: queued.id, machineId: 'server', resource: 'disk', amount: 7, at: '/b', pool: 'server:b'})
})

test('claim builders tag disk claims with a location', () => {
	assert.equal(claims.claimAt('server', 'vms', '/data/vms'), '/data/vms')
	assert.equal(claims.claimAt('server', 'vms', null), '')
	assert.equal(claims.claimAt('server', 'vms', 'relative'), '')
	assert.equal(claims.claimAt('abc123abc123', 'containers', '/data'), 'containers')
	assert.equal(claims.claimAt('scratch', 'vms', '/data'), '')
	const tagged = claims.tagClaims({claims: [disk(1), disk(2, '/kept'), {resource: 'memory', amount: 3}]}, '/x')
	assert.deepEqual(tagged.claims, [disk(1, '/x'), disk(2, '/kept'), {resource: 'memory', amount: 3}])
	assert.deepEqual(claims.tagClaims({missing: 'disk'}, '/x'), {missing: 'disk'})
	assert.deepEqual(claims.tagClaims({claims: [disk(1)]}, ''), {claims: [disk(1)]})
	const walked = claims.tagClaims({steps: [step('scratch', [disk(1)]), step('server', [disk(1)], [disk(1)])]}, '/x')
	assert.deepEqual(walked.steps, [step('scratch', [disk(1)]), step('server', [disk(1, '/x')], [disk(1, '/x')])])

	const at = (built) => built.claims.filter((c) => c.resource === 'disk').map((c) => c.at)
	assert.deepEqual(at(claims.vmCreateClaims({img: {sizeMb: 1}, diskSizeGb: 1, memoryGb: 1, at: '/d', downloadAt: '/i'})), ['/i', '/d'])
	assert.deepEqual(at(claims.vmCreateClaims({img: {sizeMb: 1}, diskSizeGb: 1, memoryGb: 1, at: 'vms'})), ['vms', 'vms'])
	assert.deepEqual(at(claims.containerCreateClaims({diskGiB: 1, imageSize: 5, at: '/c'})), ['/c', '/c'])
	assert.deepEqual(at(claims.backupClaims({usedBytes: 5, running: true, at: '/k'})), ['/k', '/k'])
	assert.deepEqual(at(claims.restoreClaims({backupBytes: 5, hostCopy: true, at: '/d', copyAt: '/k'})), ['/k', '/d'])
	assert.deepEqual(at(claims.resizeClaims({currentGb: 1, nextGb: 2, at: '/d'})), ['/d'])
	assert.deepEqual(at(claims.installClaims({imageBytes: 5, at: 'apps'})), ['apps'])
	const flat = (built) => built.steps.flatMap((s) => [...s.claims, ...s.releases].filter((c) => c.resource === 'disk').map((c) => c.at ?? null))
	const move = {guestBytes: 5, sourceId: 'server', destId: 'x', sourceAt: '/s', destAt: 'vms', copyAt: '/m'}
	assert.deepEqual(flat(claims.moveClaims(move)), ['/m', 'vms', '/s'])
	assert.deepEqual(flat(claims.moveWorkClaims({...move, scratch: {kind: 'nas'}, needed: true})), [null, 'vms', '/s', null])
	const create = {img: {sizeMb: 1}, diskSizeGb: 1, memoryGb: 1, at: '/d', downloadAt: '/i', scratch: {kind: 'nas'}, needed: true}
	assert.deepEqual(flat(claims.createWorkClaims(create)), [null, '/d', null])
	assert.deepEqual(flat(claims.createWorkClaims({...create, kind: 'manual'})), [null, '/i', '/d', null])
	assert.deepEqual(flat(claims.likeKindClaims({guestBytes: 5, firstAt: '/1', secondAt: '/2'})), [null, '/1', '/2', '/1', '/2', null])
	assert.deepEqual(flat(claims.likeKindClaims({guestBytes: 5, scratch: false, free: {server: 100}, firstAt: '/1', secondAt: '/2', copyAt: '/m'})), ['/m', '/m', '/1', '/2', '/1', '/2'])
})

async function gateFor(t, facts) {
	const ledger = await ledgerIn(t)
	const commit = createCommit({ledger, facts: async () => facts, buffers})
	const gate = createGate({
		facts: {scan: async () => {}, scanAll: async () => {}, snapshot: () => facts},
		ledger,
		commit,
		evaluateOnly: (proposal, snap) => evaluate(proposal, facts, snap ?? ledger.unfinished(), buffers),
	})
	return {gate, ledger}
}

function createOffer(at, downloadAt) {
	const base = {img: {sizeMb: 100 / 1024 ** 2}, diskSizeGb: 100 / 1024 ** 3, memoryGb: 0, at, downloadAt}
	return {...claims.createWorkClaims(base), scratchProposal: claims.createWorkClaims({...base, scratch: {kind: 'server'}, needed: true})}
}

test('the gate does not choose scratch on the pool of the short claim', async (t) => {
	const world = (scratchPool) => factsOf(machine('server', reading(900, 'server:a'), {'/d': reading(900, 'server:d'), '/i': reading(50, 'server:i')}), machine('scratch', reading(900, scratchPool)))
	const offer = () => {
		const built = createOffer('/d', '/i')
		built.steps[0].claims.reverse()
		return built
	}
	const same = await gateFor(t, world('server:i'))
	const refused = await same.gate.preview(offer())
	assert.equal(refused.verdict, 'reject')
	assert.equal(refused.usesScratch, false)
	await assert.rejects(same.gate.hold(offer()), /disk is short/)
	const apart = await gateFor(t, world('server:d'))
	assert.equal((await apart.gate.preview(offer())).usesScratch, true)
})

test('the gate compares the short claim rather than the default disk', async (t) => {
	const world = (scratchPool) => factsOf(machine('server', reading(900, 'server:a'), {'/d': reading(150, 'server:d')}), machine('scratch', reading(900, scratchPool)))
	const same = await gateFor(t, world('server:d'))
	assert.equal((await same.gate.preview(createOffer('/d', '/d'))).verdict, 'reject')
	const apart = await gateFor(t, world('server:a'))
	assert.equal((await apart.gate.preview(createOffer('/d', '/d'))).usesScratch, true)
})

const move = {guestBytes: 300, sourceId: 'server', destId: 'dest', sourceAt: '/s', copyAt: '/m', destAt: 'vms'}
const moveOffer = () => ({...claims.moveClaims(move), scratchProposal: claims.moveWorkClaims({...move, scratch: {kind: 'server'}, needed: true})})
const moveWorld = (scratchPool) => factsOf(machine('server', reading(900, 'server:a'), {'/m': reading(100, 'server:m'), '/s': reading(900, 'server:s')}), machine('dest', reading(900, 'dest:x'), {vms: reading(900, 'dest:x')}), machine('scratch', reading(900, scratchPool)))

test('a move does not choose scratch on the pool of its source', async (t) => {
	const same = await gateFor(t, moveWorld('server:m'))
	assert.equal((await same.gate.preview(moveOffer())).verdict, 'reject')
	const apart = await gateFor(t, moveWorld('server:a'))
	assert.equal((await apart.gate.preview(moveOffer())).usesScratch, true)
})

test('a move sequence does not choose scratch on the pool of the source', async (t) => {
	const plan = {kind: 'machine', id: 'one', hostId: 'dest', mode: 'offline', plainSteps: moveOffer().steps, scratchSteps: moveOffer().scratchProposal.steps}
	const run = async (pool) => {
		const facts = moveWorld(pool)
		const {gate} = await gateFor(t, facts)
		const sequence = createMoveSequence({
			machines: {movePlan: async () => plan},
			containers: {},
			resource: {gate, facts: {snapshot: () => facts}, scratch: {get: () => ({kind: 'server', path: '/x'})}, evaluate: async (p) => evaluate(p, facts, empty, buffers)},
		})
		return sequence.preview({moves: [{}]})
	}
	const same = await run('server:m')
	assert.equal(same.verdict, 'reject')
	assert.deepEqual(same.flags, [false])
	const apart = await run('server:a')
	assert.equal(apart.verdict, 'approve')
	assert.deepEqual(apart.flags, [true])
	const facts = moveWorld('server:m')
	const direct = await chooseSequence({moves: [plan], scratchDefined: true, preview: async (p) => evaluate(p, facts, empty, buffers), sharesPool: async () => true})
	assert.deepEqual(direct.flags, [false])
	assert.equal(direct.verdict.verdict, 'reject')
})

test('an exchange through scratch is refused on the same pool', async (t) => {
	const built = claims.likeKindClaims({guestBytes: 100, firstAt: '/1', secondAt: '/2'})
	const world = (pool) => factsOf(machine('server', reading(500, 'server:a'), {'/1': reading(500, 'server:p'), '/2': reading(500, 'server:q')}), machine('scratch', reading(900, pool)))
	const same = await gateFor(t, world('server:p'))
	assert.equal(await same.gate.scratchSharesPool({steps: built.steps}), true)
	const other = await gateFor(t, world('server:q'))
	assert.equal(await other.gate.scratchSharesPool({steps: built.steps}), true)
	const apart = await gateFor(t, world('server:a'))
	assert.equal(await apart.gate.scratchSharesPool({steps: built.steps}), false)
})

test('an exchange through scratch is refused on the pool of its working copies', async (t) => {
	const where = {guestBytes: 100, firstAt: '/1', secondAt: '/2', copyAt: '/m'}
	const steps = [...claims.likeKindClaims({...where, scratch: false, free: {server: Infinity}}).steps, ...claims.likeKindClaims(where).steps]
	const world = (pool) => factsOf(machine('server', reading(500, 'server:a'), {'/m': reading(500, 'server:m'), '/1': reading(500, 'server:p'), '/2': reading(500, 'server:q')}), machine('scratch', reading(900, pool)))
	for (const [pool, shared] of [['server:m', true], ['server:p', true], ['server:q', true], ['server:a', false]]) {
		const {gate} = await gateFor(t, world(pool))
		assert.equal(await gate.scratchSharesPool({steps}), shared, pool)
	}
})
