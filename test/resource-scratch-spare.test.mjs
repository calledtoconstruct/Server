import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import fs, {existsSync, readdirSync, readFileSync} from 'node:fs'
import {chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import os from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {likeKindClaims, moveClaims, moveWorkClaims} from '../omarchyd/resource/claims.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {withInternal} from '../omarchyd/resource/internal.mjs'
import {createMoveSequence} from '../omarchyd/resource/move-sequence.mjs'
import {SCRATCH_CHUNK} from '../omarchyd/resource/scratch-files.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {assertSameBytes, channelKey, fakeChannel, sha256} from './scratch-channel-fixture.mjs'

const SOURCE = 'abc123abc123'
const DEST = 'def456def456'
const HOLD = 'aaa111aaa111'
const GB = 1024 ** 3
const joined = {kind: 'joined', computerId: HOLD, path: '/mnt/scratch'}
const DIRECT = ['scratch.write', 'guest.move.write', 'guest.move.clear', 'scratch.clear']
const COPIED = ['guest.move.copy', ...DIRECT]
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
const ops = (steps) => steps.map((step) => step.operation)
const usesScratch = (proposal) => (proposal.steps ?? []).some((step) => step.machineId === 'scratch')

async function tempDir(t) {
	const dir = await realpath(await mkdtemp(join(os.tmpdir(), 'scratch-spare-')))
	t.after(() => rm(dir, {recursive: true, force: true}))
	return dir
}

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		const found = await fn()
		if (found) return found
		await tick()
	}
	assert.fail('timed out')
}

function gate({onHold = () => {}, adoptable = null} = {}) {
	const state = {held: [], previewed: [], finished: 0}
	state.gate = {
		preview: async (proposal) => (state.previewed.push(proposal), {verdict: 'approve', reasons: []}),
		hold: async (proposal) => {
			state.held.push(proposal)
			await onHold(proposal)
			return 'job-1'
		},
		finish: async () => void state.finished++,
		usesScratch: () => true,
		adoptable: () => adoptable,
	}
	return state
}

const agent = (id, ability) => ({id, name: id, online: true, allowed: {manage: true, [ability]: true}, on: {manage: true, [ability]: true}})
const vmKey = (id, backupId, name) => channelKey(id, {store: 'vm', backupId, name})
const guestKey = (id, name) => channelKey(id, {store: 'guest', name})
const callsOf = (channel, verb) => channel.calls.filter((call) => call.verb === verb)

function vmConnector(channel, {on = {}, backup = {}} = {}) {
	const landed = {}
	return {
		landed,
		list: async () => [SOURCE, DEST, HOLD].map((id) => agent(id, 'vms')),
		pullBackup: (...args) => channel.pullBackup(...args),
		pushBackup: channel.pushBackup,
		call: async (id, verb, args = {}) => {
			const scratched = await channel.call(id, verb, args)
			if (scratched !== undefined) return scratched
			if (on[verb]) {
				const answer = await on[verb](id, args)
				if (answer !== undefined) return answer
			}
			if (verb === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, threads: 4, memoryMb: 8192}
			if (verb === 'vm-state') return {'omarchy-abcd1234': 'shut off'}
			if (verb === 'vm-migrate-probe') return {ok: true}
			const prefix = vmKey(id, args.backupId, '')
			const files = () => [...channel.files].filter(([k]) => k.startsWith(prefix)).map(([k, body]) => [k.slice(prefix.length), body])
			if (verb === 'vm-backup') for (const [name, body] of Object.entries(backup)) channel.files.set(prefix + name, body)
			if (verb === 'vm-backup-files') return {files: files().map(([name, body]) => ({name, size: body.length}))}
			if (verb === 'vm-backup-chunk') return channel.slice(prefix + args.name, args.offset, args.length)
			if (verb === 'vm-backup-put') channel.put(prefix + args.name, args.offset, Buffer.from(args.data, 'base64'))
			if (verb === 'vm-backup-import') landed[id] = Object.fromEntries(files())
			if (verb === 'vm-backup-delete') for (const [name] of files()) channel.files.delete(prefix + name)
			return 'ok'
		},
	}
}

const facts = (free) => ({revision: 1, machines: Object.fromEntries(Object.entries(free).map(([id, room]) => [id, {id, state: 'current', pools: {vms: {capacity: 100_000, free: room, pool: id}}, resources: {disk: {capacity: 100_000, free: room, pool: id}, memory: {capacity: 1000, free: 800}}}]))})
const verdictOf = (built, free) => evaluate(built, facts(free), {promises: [], jobs: []}, {disk: {fixed: 1}, memory: {fixed: 1}})
const judge = (built, free) => verdictOf(built, free).verdict

test('a move that still copies on its source claims that copy', () => {
	const move = {guestBytes: 1000, sourceId: 'a', destId: 'b', sourceAt: 'vms', destAt: 'vms', scratch: {kind: 'server'}, needed: true}
	assert.deepEqual(ops(moveWorkClaims(move).steps), DIRECT)
	const built = moveWorkClaims({...move, sourceCopy: true})
	assert.deepEqual(ops(built.steps), COPIED)
	assert.deepEqual(built.steps[0], moveClaims(move).steps[0])
	assert.deepEqual(verdictOf(built, {a: 500, b: 5000, scratch: 5000}).reasons, ['step 1 guest.move.copy: disk is short'])
	assert.equal(judge(built, {a: 5000, b: 5000, scratch: 5000}), 'approve')
	assert.equal(judge(moveWorkClaims(move), {a: 500, b: 5000, scratch: 5000}), 'approve')
	assert.deepEqual(moveWorkClaims({...move, needed: false, sourceCopy: true}), moveClaims(move))
})

test('exchange claims clear both disks before writing either', () => {
	const built = likeKindClaims({guestBytes: 900, firstBytes: 300, secondBytes: 900})
	assert.deepEqual(built.steps.map((step) => [step.operation, (step.claims[0] ?? step.releases[0]).amount]), [
		['scratch.write', 1200], ['guest.clear', 300], ['guest.clear', 900], ['guest.move', 900], ['scratch.restore', 300], ['scratch.clear', 1200],
	])
	assert.equal(judge(built, {server: 10, scratch: 5000}), 'approve')
	assert.equal(judge(built, {server: 10, scratch: 1000}), 'reject')
	assert.equal(likeKindClaims({guestBytes: 400}).steps[0].claims[0].amount, 800)
	const apart = likeKindClaims({guestBytes: 900, firstBytes: 300, secondBytes: 900, firstHost: 'a', secondHost: 'b'})
	assert.equal(judge(apart, {a: 700, b: 10, scratch: 5000}), 'approve')
	assert.equal(judge(apart, {a: 500, b: 10, scratch: 5000}), 'reject')
})

test('an exchange without scratch claims both held copies', () => {
	const built = likeKindClaims({guestBytes: 900, firstBytes: 300, secondBytes: 900, scratch: false, free: {server: 1200}})
	assert.deepEqual(built.steps.map((step) => [step.operation, step.claims[0].amount]), [['guest.move.copy', 300], ['guest.move.write', 900]])
	assert.equal(likeKindClaims({guestBytes: 900, firstBytes: 300, secondBytes: 900, scratch: false, free: {server: 1100}}).refused, true)
})

async function createEnv(t, {channel = fakeChannel(), on = {}, local = false, kind = 'cloud', hostId = DEST, run = async () => {}, before = async () => {}} = {}) {
	const root = await tempDir(t)
	const dataDir = join(root, 'data')
	const scratch = join(root, 'scratch')
	const catalog = join(root, 'catalog.json')
	const body = randomBytes(SCRATCH_CHUNK + 21)
	await mkdir(dataDir)
	await mkdir(scratch)
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind, ...(kind === 'iso' ? {install: 'manual'} : {}), url: `https://example.test/test.${kind === 'iso' ? 'iso' : 'qcow2'}`, sha256: sha256(body), sizeMb: 1, adminGroup: 'sudo'}]}))
	const g = gate()
	const connector = vmConnector(channel, {on})
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		fetchImpl: async () => (await before(), new Response(body, {status: 200, headers: {'content-length': String(body.length)}})),
		run: async (cmd, args, opts) => {
			await run(cmd, args)
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts?.input}).toString()
			if (cmd === 'qemu-img' && args?.[0] === 'convert') await writeFile(String(args.at(-1)), 'converted')
			if (cmd === 'qemu-img' && args?.[0] === 'create') await writeFile(String(args.at(-2)), 'created')
			return ''
		},
		kvmDevice: join(root, 'kvm'),
		catalogTtlMs: 0,
		resourceScratch: () => (local ? {kind: 'server', path: scratch} : joined),
		connector,
		resourceGate: g.gate,
	})
	await machines.ready
	const start = () => machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: kind === 'iso' ? 20 : 10, username: 'chris', password: 'hunter2', connector: false, ...(hostId ? {hostId} : {})})
	const create = async () => {
		const {id} = await start()
		await until(() => g.finished)
		return JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')).machines.find((m) => m.id === id)
	}
	const left = async () => [...channel.files.keys(), ...await readdir(join(scratch, 'modc-scratch')).catch(() => [])]
	return {channel, connector, body, create, start, machines, left, g}
}

test('a remote create through scratch adopts the staged disk', async (t) => {
	for (const local of [false, true]) {
		const env = await createEnv(t, {local})
		const row = await env.create()
		assert.equal(row.errorMessage, undefined)
		assert.deepEqual(callsOf(env.channel, 'vm-backup-import').map((call) => call.args), [{guestId: row.id, backupId: `scratch-${row.id}`, disks: ['disk0'], adopt: true}])
		assert.deepEqual(await env.left(), [])
	}
})

test('a remote create falls back to the old import when the connector rejects adopt', async (t) => {
	const env = await createEnv(t, {on: {'vm-backup-import': (_id, args) => {
		if ('adopt' in args) throw new RpcError('BAD_GATEWAY', 'Unexpected field')
	}}})
	const row = await env.create()
	assert.equal(row.errorMessage, undefined)
	assert.deepEqual(callsOf(env.channel, 'vm-backup-import').map((call) => call.args.adopt), [true, undefined])
	assertSameBytes(env.connector.landed[DEST]['disk0.qcow2'], env.body)
	assert.deepEqual(await env.left(), [])
})

test('a failed remote create clears staged and scratch files', async (t) => {
	const refuse = {'vm-backup-import': () => {
		throw new RpcError('BAD_GATEWAY', 'That disk isn’t a standalone qcow2 image')
	}}
	for (const local of [false, true]) {
		const env = await createEnv(t, {local, on: refuse})
		assert.match((await env.create()).errorMessage, /standalone/)
		assert.equal(callsOf(env.channel, 'vm-backup-import').length, 1)
		assert.deepEqual(await env.left(), [])

		const cut = await createEnv(t, {local, channel: fakeChannel({old: [DEST]}), on: {'vm-backup-put': (_id, args) => {
			if (args.offset > 0 || local) throw new RpcError('BAD_GATEWAY', 'link lost')
		}}})
		assert.match((await cut.create()).errorMessage, /link lost/)
		assert.equal(callsOf(cut.channel, 'vm-backup-delete').length, 1)
		assert.deepEqual(await cut.left(), [])
	}
	const resize = await createEnv(t, {local: true, run: async (cmd, args) => {
		if (cmd === 'qemu-img' && args[0] === 'resize') throw new Error('resize failed')
	}})
	assert.match((await resize.create()).errorMessage, /resize failed/)
	assert.deepEqual(await resize.left(), [])
	const channel = fakeChannel()
	const call = channel.call
	channel.call = async (id, verb, args) => {
		if (verb === 'scratch-convert') throw new Error('convert failed')
		return call(id, verb, args)
	}
	const convert = await createEnv(t, {channel})
	assert.match((await convert.create()).errorMessage, /convert failed/)
	assert.deepEqual(await convert.left(), [])
})

const disk = (id, file) => ({id, file, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8})
const machine = (id, disks, extra = {}) => ({
	id, name: id, osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'stopped', hostId: 'server',
	layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks}, ...extra,
})

async function moveEnv(t, {channel = fakeChannel(), local = false, seed = false, extra = {}, g = gate(), size} = {}) {
	const root = await tempDir(t)
	const data = join(root, 'data')
	const scratch = join(root, 'scratch')
	const body = randomBytes(SCRATCH_CHUNK * 2 + 77)
	const seedBody = Buffer.from('seed-bytes')
	const place = local ? {kind: 'server', path: scratch} : joined
	await mkdir(join(data, 'machines'), {recursive: true})
	await mkdir(scratch)
	const disks = [disk('disk0', 'disk.qcow2')]
	if (seed) disks.push({id: 'seed', role: 'seed', file: 'seed.iso', device: 'cdrom', bus: 'sata', format: 'raw'})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [machine('abcd1234', disks, {hostId: SOURCE, ...extra})]}))
	channel.files.set(guestKey(SOURCE, 'disk.qcow2'), body)
	channel.files.set(guestKey(SOURCE, 'seed.iso'), seedBody)
	const state = {ready: true, hash: null, stamp: '1:2:3', timeouts: []}
	const connector = vmConnector(channel, {
		backup: {'disk0.qcow2': Buffer.from('copied'), 'machine.json': Buffer.from('{}')},
		on: {'vm-guest-files': (id, args) => {
			if (state.ready === 'old') throw new RpcError('BAD_GATEWAY', 'Unknown action')
			if (!state.ready) return JSON.stringify({ready: false, files: []})
			const rows = [...args.disks.map((d) => [`${d.id}.qcow2`, d.file]), ...(args.seed ? [['seed.iso', 'seed.iso']] : [])]
			return JSON.stringify({ready: true, files: rows.map(([name, file]) => {
				const bytes = channel.files.get(guestKey(id, file))
				return {name, file, size: size ?? bytes.length, stamp: state.stamp, ...(args.hash ? {sha256: state.hash ?? sha256(bytes)} : {})}
			})})
		}},
	})
	const call = connector.call
	connector.call = (id, verb, args, timeout) => {
		if (verb === 'vm-guest-files') state.timeouts.push({hash: args.hash === true, timeout})
		return call(id, verb, args, timeout)
	}
	const machines = createMachines({
		dataDir: data,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return '{"format":"qcow2"}'
			if (cmd === 'qemu-img' && args[0] === 'convert') return await writeFile(args.at(-1), await readFile(args.at(-2))), ''
			if (cmd === 'virsh') return (args[0] === '-c' ? args[2] : args[0]) === 'list' ? ' Id   Name   State\n------------------\n' : '10\n'
			return ''
		},
		kvmDevice: join(root, 'no-kvm'),
		resourceScratch: () => place,
		resourceGate: g.gate,
		connector,
	})
	await machines.ready
	const input = (to = DEST) => ({id: 'abcd1234', hostId: to, mode: 'offline'})
	const move = (to, flags) => machines.procedures['machines.move'].run(flags ? withInternal(input(to), flags) : input(to))
	return {data, scratch, place, body, seedBody, channel, connector, machines, state, g, input, move, guest: join(data, 'machines', 'vms', 'abcd1234')}
}

test('a stopped guest on a joined computer streams straight to scratch', async (t) => {
	const env = await moveEnv(t, {seed: true})
	await env.move(DEST)
	assert.deepEqual(ops(env.g.held[0].scratchProposal.steps), DIRECT)
	assert.deepEqual(ops(env.g.held[0].steps), ['guest.move.copy', 'guest.move.write', 'guest.move.clear'])
	assert.equal(callsOf(env.channel, 'vm-backup').length, 0)
	assert.deepEqual([...new Map(env.channel.streams.filter((s) => s.id === SOURCE).map((s) => [s.spec.name, s.spec])).values()], [
		{store: 'guest', guestId: 'abcd1234', name: 'disk.qcow2'}, {store: 'guest', guestId: 'abcd1234', name: 'seed.iso'},
	])
	const landed = env.connector.landed[DEST]
	assert.deepEqual(Object.keys(landed).sort(), ['disk0.qcow2', 'machine.json', 'seed.iso'])
	assertSameBytes(landed['disk0.qcow2'], env.body)
	assertSameBytes(landed['seed.iso'], env.seedBody)
	const meta = JSON.parse(landed['machine.json'])
	assert.deepEqual({format: meta.format, sourceId: meta.sourceId, notes: meta.notes, live: meta.live, disks: meta.disks, id: meta.machine.id}, {format: 1, sourceId: 'abcd1234', notes: '', live: false, disks: ['disk0'], id: 'abcd1234'})
	assert.equal(meta.hashes['disk0.qcow2'], sha256(env.body))
	assert.equal(typeof meta.createdAt, 'number')
	assert.deepEqual([...env.channel.files.keys()].filter((key) => key.startsWith(HOLD)), [])
})

test('a direct move onto this server works through either kind of scratch', async (t) => {
	for (const local of [true, false]) {
		const env = await moveEnv(t, {local, seed: true})
		await env.move('server')
		assert.equal(callsOf(env.channel, 'vm-backup').length, 0)
		assertSameBytes(await readFile(join(env.guest, 'disk.qcow2')), env.body)
		assertSameBytes(await readFile(join(env.guest, 'seed.iso')), env.seedBody)
		assert.deepEqual(await readdir(join(env.scratch, 'modc-scratch')).catch(() => []), [])
	}
})

test('a copied move onto this server keeps the staged disk intact', async (t) => {
	const env = await moveEnv(t, {local: true})
	env.state.ready = false
	await env.move('server')
	assert.equal(callsOf(env.channel, 'vm-backup').length, 1)
	assert.equal(String(await readFile(join(env.guest, 'disk.qcow2'))), 'copied')
	assert.deepEqual(await readdir(join(env.scratch, 'modc-scratch')).catch(() => []), [])
})

test('a direct move writes chunks to joined scratch without a channel', async (t) => {
	const env = await moveEnv(t, {channel: fakeChannel({old: [HOLD]})})
	await env.move(DEST)
	assert.equal(callsOf(env.channel, 'vm-backup').length, 0)
	assert.equal(callsOf(env.channel, 'scratch-write').some((call) => /^move-abcd1234-[0-9a-f]+-disk0\.qcow2$/.test(call.args.name)), true)
	assertSameBytes(env.connector.landed[DEST]['disk0.qcow2'], env.body)
})

test('a direct move leaves an install seed behind', async (t) => {
	const env = await moveEnv(t, {seed: true, extra: {installSeed: true}})
	await env.move(DEST)
	assert.equal(callsOf(env.channel, 'vm-backup').length, 0)
	assert.deepEqual(Object.keys(env.connector.landed[DEST]).sort(), ['disk0.qcow2', 'machine.json'])
})

test('a direct move claims the bytes it will stream', async (t) => {
	const env = await moveEnv(t, {size: 9 * GB})
	const plan = await env.machines.movePlan(env.input())
	assert.equal(plan.scratchSteps[0].claims[0].amount, 9 * GB)
	assert.equal(plan.plainSteps[0].claims[0].amount, 8 * GB)
})

test('a guest that can’t stream keeps claiming and making the source copy', async (t) => {
	for (const ready of [false, 'old']) {
		const env = await moveEnv(t)
		env.state.ready = ready
		assert.deepEqual(ops((await env.machines.movePlan(env.input())).scratchSteps), COPIED)
		await env.move(DEST)
		assert.deepEqual(ops(env.g.held[0].scratchProposal.steps), COPIED)
		assert.deepEqual(env.g.held[0].scratchProposal.steps[0], env.g.held[0].steps[0])
		assert.equal(String(env.connector.landed[DEST]['disk0.qcow2']), 'copied')
	}
})

test('a guest whose disks the channel can’t read keeps the source copy', async (t) => {
	for (const channel of [fakeChannel({old: [SOURCE]}), fakeChannel({fail: (kind, _id, spec) => {
		if (kind === 'pull' && spec.store === 'guest') throw new RpcError('BAD_GATEWAY', 'That machine’s disk can’t be read from here')
	}})]) {
		const env = await moveEnv(t, {channel})
		assert.deepEqual(ops((await env.machines.movePlan(env.input())).scratchSteps), COPIED)
		await env.move(DEST)
		assert.deepEqual(ops(env.g.held[0].scratchProposal.steps), COPIED)
		assert.equal(String(env.connector.landed[DEST]['disk0.qcow2']), 'copied')
	}
	const unlocked = await moveEnv(t, {extra: {layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{...disk('disk0', 'disk.qcow2'), cache: 'unsafe'}]}}})
	assert.deepEqual(ops((await unlocked.machines.movePlan(unlocked.input())).scratchSteps), COPIED)
})

test('a guest that starts while its disks stream stops the move', async (t) => {
	let env
	const channel = fakeChannel({fail: (kind, _id, spec) => {
		if (kind === 'pulled' && spec.store === 'guest') env.state.ready = false
	}})
	env = await moveEnv(t, {channel})
	await assert.rejects(env.move(DEST), {code: 'PRECONDITION_FAILED'})
	assert.deepEqual(ops(env.g.held[0].scratchProposal.steps), DIRECT)
	assert.equal(callsOf(channel, 'vm-backup').length + callsOf(channel, 'vm-backup-import').length + callsOf(channel, 'vm-undefine').length, 0)
})

test('a guest that ran and stopped while its disks streamed stops the move', async (t) => {
	let env
	const channel = fakeChannel({fail: (kind, _id, spec) => {
		if (kind === 'pulled' && spec.store === 'guest') env.state.stamp = '1:9:9'
	}})
	env = await moveEnv(t, {channel})
	await assert.rejects(env.move(DEST), {code: 'PRECONDITION_FAILED'})
	assert.equal(callsOf(channel, 'vm-backup-import').length + callsOf(channel, 'vm-undefine').length, 0)
	const unstamped = await moveEnv(t)
	unstamped.state.stamp = undefined
	assert.deepEqual(ops((await unstamped.machines.movePlan(unstamped.input())).scratchSteps), COPIED)
})

test('the check before a move is brief and skipped for an invalid destination', async (t) => {
	const env = await moveEnv(t)
	for (const dest of ['', SOURCE, 'nonsense', '999999999999']) {
		await assert.rejects(env.move(dest))
		await env.machines.movePlan(env.input(dest))
	}
	assert.deepEqual(env.state.timeouts, [])
	await env.move(DEST)
	const probes = env.state.timeouts.filter((row) => !row.hash)
	assert.ok(probes.length >= 2)
	for (const row of probes) assert.ok(row.timeout <= 60_000, String(row.timeout))
	assert.ok(env.state.timeouts.find((row) => row.hash).timeout > 60 * 60_000)
})

test('the choice made before the hold decides how the move runs', async (t) => {
	let env
	env = await moveEnv(t, {g: gate({onHold: () => void (env.state.ready = false)})})
	await assert.rejects(env.move(DEST), {code: 'PRECONDITION_FAILED'})
	assert.equal(callsOf(env.channel, 'vm-backup').length, 0)
	assert.equal(env.g.finished, 1)

	env = await moveEnv(t, {g: gate({onHold: () => void (env.state.ready = true)})})
	env.state.ready = false
	await env.move(DEST)
	assert.equal(String(env.connector.landed[DEST]['disk0.qcow2']), 'copied')
})

test('a replayed move follows the steps its job recorded', async (t) => {
	const recorded = (sourceCopy) => ({id: 'job-1', usesScratch: true, steps: moveWorkClaims({guestBytes: 8 * GB, sourceId: SOURCE, destId: DEST, scratch: joined, needed: true, sourceCopy}).steps})
	const copied = await moveEnv(t, {g: gate({adoptable: recorded(true)})})
	await copied.move(DEST)
	assert.equal(String(copied.connector.landed[DEST]['disk0.qcow2']), 'copied')
	const direct = await moveEnv(t, {g: gate({adoptable: recorded(false)})})
	direct.state.ready = false
	await assert.rejects(direct.move(DEST), {code: 'PRECONDITION_FAILED'})
	assert.deepEqual(ops(direct.g.held[0].scratchProposal.steps), DIRECT)
	assert.equal(callsOf(direct.channel, 'vm-backup').length, 0)
})

test('a direct copy that does not verify stops the move', async (t) => {
	for (const local of [true, false]) {
		const env = await moveEnv(t, {local})
		env.state.hash = '0'.repeat(64)
		await assert.rejects(env.move(DEST), /did not verify/)
		assert.equal(callsOf(env.channel, 'vm-backup-import').length, 0)
		assert.equal(callsOf(env.channel, 'vm-undefine').length, 0)
	}
})

test('a move sequence carries the choice its plan made', async (t) => {
	const sequenceOf = (env, onHold) => createMoveSequence({machines: env.machines, containers: {}, resource: {
		scratch: {get: () => env.place},
		evaluate: async (proposal) => (usesScratch(proposal) ? {verdict: 'approve', reasons: []} : {verdict: 'reject', reasons: ['step 1: disk is short']}),
		gate: {hold: async () => (onHold(), 'job-seq'), finish: async () => {}},
		commit: {finishStep: async () => ({verdict: 'approve'})},
	}})
	const direct = await moveEnv(t)
	await assert.rejects(sequenceOf(direct, () => (direct.state.ready = false)).run({moves: [direct.input()]}), {code: 'PRECONDITION_FAILED'})
	assert.equal(callsOf(direct.channel, 'vm-backup').length, 0)
	const copied = await moveEnv(t)
	copied.state.ready = false
	await sequenceOf(copied, () => (copied.state.ready = true)).run({moves: [copied.input()]})
	assert.equal(String(copied.connector.landed[DEST]['disk0.qcow2']), 'copied')
	const fine = await moveEnv(t)
	await sequenceOf(fine, () => {}).run({moves: [fine.input()]})
	assertSameBytes(fine.connector.landed[DEST]['disk0.qcow2'], fine.body)
})

const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {'image.os': 'Debian'}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}

async function containerEnv(t, {channel = fakeChannel(), hash, onServer = false} = {}) {
	const root = await tempDir(t)
	const backups = join(root, 'backups')
	await mkdir(backups)
	await mkdir(join(root, 'tar', 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
	await writeFile(join(root, 'tar', 'backup', 'container', 'backup.yaml'), 'container:\n  architecture: x86_64\n  config:\n    image.os: Debian\n  devices:\n    root:\n      size: 8GiB\n      type: disk\n')
	await writeFile(join(root, 'tar', 'backup', 'container', 'rootfs', 'etc', 'hostname'), 'web\n')
	execFileSync('tar', ['-czf', join(root, 'web.tar.gz'), '-C', join(root, 'tar'), 'backup'])
	const body = await readFile(join(root, 'web.tar.gz'))
	const key = (id, name) => channelKey(id, {store: 'lxc', name})
	const g = gate()
	const seen = {incus: []}
	const containers = createContainers({
		serverHostname: () => 'web',
		backupsDir: backups,
		allowBackups: async () => {},
		resourceScratch: () => joined,
		resourceGate: g.gate,
		run: async (args) => {
			seen.incus.push(args)
			if (args[0] === 'list') return JSON.stringify(onServer ? [WEB] : [])
			if (args[0] === 'info' || args[0] === 'query') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'image' && args[1] === 'import') seen.held = [...channel.files].filter(([k]) => k.startsWith(HOLD)).map(([k, v]) => [k.split(':').at(-1), v])
			return ''
		},
		connector: {
			list: async () => [SOURCE, DEST, HOLD].map((id) => agent(id, 'containers')),
			pullBackup: channel.pullBackup,
			pushBackup: channel.pushBackup,
			call: async (id, verb, args = {}) => {
				const scratched = await channel.call(id, verb, args)
				if (scratched !== undefined) return scratched
				if (verb === 'lxc-list') return JSON.stringify(id === SOURCE && !onServer ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-backup') {
					channel.files.set(key(id, args.file), body)
					channel.files.set(key(id, `${args.file}.sha256`), Buffer.from(`${hash ?? sha256(body)}\n`))
				}
				if (verb === 'lxc-backup-stat') {
					if (!channel.files.has(key(id, args.file))) throw new Error('No such backup')
					return JSON.stringify({size: channel.files.get(key(id, args.file)).length})
				}
				if (verb === 'lxc-backup-chunk') return JSON.stringify(channel.slice(key(id, args.file), args.offset, args.length))
				return JSON.stringify({ok: true})
			},
		},
	})
	const input = onServer ? {name: 'web', toHostId: DEST, mode: 'offline'} : {name: 'web', hostId: SOURCE, toHostId: 'server', mode: 'offline'}
	const move = (flags) => containers.procedures['containers.move'].run(flags ? withInternal(input, flags) : input)
	return {backups, body, channel, containers, g, seen, input, move}
}

test('a container move from a joined computer is offered no scratch', async (t) => {
	const env = await containerEnv(t)
	const plan = await env.containers.movePlan(env.input)
	assert.deepEqual(ops(plan.plainSteps), ['guest.move.copy', 'guest.move.write', 'guest.move.clear'])
	assert.deepEqual(plan.scratchSteps, [])
	env.g.gate.usesScratch = () => false
	await env.move()
	for (const proposal of [...env.g.previewed, ...env.g.held]) {
		assert.equal(proposal.scratchProposal, undefined)
		assert.deepEqual(proposal.steps, plan.plainSteps)
	}
	assert.equal(env.g.held.length, 1)
	const here = await containerEnv(t, {onServer: true})
	assert.deepEqual(ops((await here.containers.movePlan(here.input)).scratchSteps), DIRECT)
})

test('a relayed container copy on joined scratch is verified there', async (t) => {
	const forced = {resourceResume: true, resourceSequence: true, useScratch: true}
	for (const old of [[], [HOLD]]) {
		const bad = await containerEnv(t, {channel: fakeChannel({old}), hash: '0'.repeat(64)})
		await assert.rejects(bad.move(forced), /hash does not match/)
		assert.equal(bad.seen.held, undefined)
		assert.deepEqual(await readdir(bad.backups), [])

		const good = await containerEnv(t, {channel: fakeChannel({old})})
		await good.move(forced)
		const held = Object.fromEntries(good.seen.held.map(([name, bytes]) => [name.endsWith('.sha256') ? 'side' : 'body', bytes]))
		assertSameBytes(held.body, good.body)
		assert.equal(String(held.side), `${sha256(good.body)}\n`)
		assert.deepEqual(await readdir(good.backups), [])
	}
})

async function exchangeEnv(t, {local = false, channel = fakeChannel(), link = false} = {}) {
	const root = await tempDir(t)
	const data = join(root, 'data')
	const scratch = join(root, 'scratch')
	const pool = join(root, 'pool')
	await mkdir(scratch)
	await mkdir(pool)
	const files = []
	const before = []
	const rows = []
	for (const [id, fill] of [['aaaaaaaa', 1], ['bbbbbbbb', 2]]) {
		const dir = join(data, 'machines', 'vms', id)
		await mkdir(dir, {recursive: true})
		const disks = []
		for (const name of ['disk0', 'disk1']) {
			const file = join(dir, `${name}.qcow2`)
			const real = link ? join(pool, `${id}-${name}.qcow2`) : file
			const body = Buffer.alloc(1000 * fill + files.length, fill)
			await writeFile(real, body)
			await chmod(real, 0o640)
			if (link) await symlink(real, file)
			files.push(real)
			before.push(body)
			disks.push(disk(name, file))
		}
		rows.push(machine(id, disks))
	}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: rows}))
	const held = []
	const machines = createMachines({
		dataDir: data,
		run: async () => '',
		kvmDevice: join(root, 'no-kvm'),
		resourceScratch: () => (local ? {kind: 'server', path: scratch} : joined),
		connector: vmConnector(channel),
		resourceGate: {
			preview: async (proposal) => (usesScratch(proposal) ? {verdict: 'approve', reasons: []} : {verdict: 'reject', reasons: ['scratch']}),
			hold: async (proposal) => (held.push(proposal), 'job-exchange'),
			finish: async () => {},
		},
	})
	await machines.ready
	const present = () => files.map((file) => existsSync(file))
	const now = () => files.map((file) => readFileSync(file))
	const strays = () => [...new Set(files.map(dirname))].flatMap((dir) => readdirSync(dir)).filter((name) => !name.endsWith('.qcow2'))
	const exchange = () => machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'})
	return {files, before, after: [before[2], before[3], before[0], before[1]], channel, held, present, now, strays, exchange, scratch, data}
}

function watchFs(t, name, hook) {
	const real = fs.promises[name]
	fs.promises[name] = async (...args) => {
		await hook(...args)
		return real(...args)
	}
	syncBuiltinESMExports()
	t.after(() => {
		fs.promises[name] = real
		syncBuiltinESMExports()
	})
}

test('an exchange through scratch removes every original before writing', async (t) => {
	for (const [local, link] of [[true, false], [true, true], [false, false], [false, true]]) {
		const env = await exchangeEnv(t, {local, link})
		const writes = []
		const removed = []
		await t.test(`${local ? 'local' : 'joined'}${link ? ' linked' : ''}`, async (s) => {
			watchFs(s, 'rename', (from, to) => {
				if (env.files.includes(to)) writes.push({from, to, present: env.present()})
			})
			watchFs(s, 'rm', (path) => {
				if (env.files.includes(path) && !removed.length) {
					removed.push(local ? readdirSync(join(env.scratch, 'modc-scratch', 'exchange-aaaaaaaa-bbbbbbbb')).length : env.channel.files.size)
				}
			})
			assert.equal(await env.exchange(), true)
		})
		assert.deepEqual(removed, [4])
		assert.equal(writes.length, 4)
		assert.deepEqual(writes[0].present, [false, false, false, false])
		for (const {from, to} of writes) {
			assert.notEqual(from, to)
			assert.equal(dirname(from), dirname(to))
		}
		assertSameBytes(env.now(), env.after)
		for (const file of env.files) assert.equal((await stat(file)).mode & 0o777, 0o640)
		assert.deepEqual(env.strays(), [])
		if (link) assert.equal((await lstat(join(env.data, 'machines', 'vms', 'aaaaaaaa', 'disk0.qcow2'))).isSymbolicLink(), true)
		assert.deepEqual(ops(env.held[0].steps), ['scratch.write', 'guest.clear', 'guest.clear', 'guest.move', 'scratch.restore', 'scratch.clear'])
	}
})

test('an exchange keeps every original when a later copy does not verify', async (t) => {
	const channel = fakeChannel()
	const call = channel.call
	channel.call = async (id, verb, args) => (verb === 'scratch-hash' && args.name === 'bbbbbbbb-disk1.qcow2' ? {sha256: '0'.repeat(64), flushed: true} : call(id, verb, args))
	const env = await exchangeEnv(t, {channel})
	const inodes = await Promise.all(env.files.map(async (file) => (await stat(file)).ino))
	await assert.rejects(env.exchange(), /did not verify/)
	assertSameBytes(env.now(), env.before)
	assert.deepEqual(await Promise.all(env.files.map(async (file) => (await stat(file)).ino)), inodes)
	assert.equal(channel.streams.some((s) => s.mode === 'pull'), false)
})

test('a failed exchange restores the originals it removed', async (t) => {
	for (const [local, link, at] of [[true, false, 0], [true, true, 2], [false, false, 1], [false, true, 3]]) {
		const env = await exchangeEnv(t, {local, link})
		await t.test(`${local ? 'local' : 'joined'} write ${at}`, async (s) => {
			let count = 0
			watchFs(s, 'rename', (_from, to) => {
				if (env.files.includes(to) && count++ === at) throw new Error('disk failed')
			})
			await assert.rejects(env.exchange(), /disk failed/)
		})
		assertSameBytes(env.now(), env.before)
		for (const file of env.files) assert.equal((await stat(file)).mode & 0o777, 0o640)
		assert.deepEqual(env.strays(), [])
	}
})

test('an exchange restores originals when one can’t be removed or lands wrong', async (t) => {
	const stuck = await exchangeEnv(t, {local: true})
	await t.test('removal', async (s) => {
		let count = 0
		watchFs(s, 'rm', (path) => {
			if (stuck.files.includes(path) && count++ === 2) throw new Error('busy disk')
		})
		await assert.rejects(stuck.exchange(), /busy disk/)
	})
	assertSameBytes(stuck.now(), stuck.before)

	const channel = fakeChannel()
	const env = await exchangeEnv(t, {channel})
	const pull = channel.pullBackup
	let spoiled = false
	channel.pullBackup = (id, spec, write) => pull(id, spec, async (buf) => {
		if (spoiled) return write(buf)
		spoiled = true
		return write(Buffer.alloc(buf.length, 9))
	})
	await assert.rejects(env.exchange(), /final copy did not verify/)
	assertSameBytes(env.now(), env.before)
})

test('an exchange refuses two disks that are one file', async (t) => {
	const env = await exchangeEnv(t, {local: true})
	await rm(env.files[2])
	await symlink(env.files[0], env.files[2])
	await assert.rejects(env.exchange(), {code: 'PRECONDITION_FAILED'})
	assertSameBytes(await readFile(env.files[0]), env.before[0])
})

test('an exchange refuses joined copies the connector did not flush', async (t) => {
	const unflushed = fakeChannel()
	const call = unflushed.call
	unflushed.call = async (id, verb, args) => {
		const row = await call(id, verb, args)
		return verb === 'scratch-hash' && args.name === 'bbbbbbbb-disk1.qcow2' ? {sha256: row.sha256} : row
	}
	for (const channel of [fakeChannel({old: [HOLD]}), unflushed]) {
		const env = await exchangeEnv(t, {channel})
		const inodes = await Promise.all(env.files.map(async (file) => (await stat(file)).ino))
		await assert.rejects(env.exchange(), {code: 'PRECONDITION_FAILED'})
		assertSameBytes(env.now(), env.before)
		assert.deepEqual(await Promise.all(env.files.map(async (file) => (await stat(file)).ino)), inodes)
		assert.equal(channel.files.size, 0)
	}
})

async function watchSyncs(t, hook) {
	const real = fs.promises.open
	fs.promises.open = async (path, ...rest) => {
		const fh = await real(path, ...rest)
		const sync = fh.sync.bind(fh)
		fh.sync = async () => {
			await hook(String(path))
			return sync()
		}
		return fh
	}
	syncBuiltinESMExports()
	t.after(() => {
		fs.promises.open = real
		syncBuiltinESMExports()
	})
}

const fsError = (code) => Object.assign(new Error(`sync failed: ${code}`), {code})
const heldDir = (env) => join(env.scratch, 'modc-scratch', 'exchange-aaaaaaaa-bbbbbbbb')

test('an exchange flushes folders before it removes originals or held copies', async (t) => {
	for (const local of [true, false]) {
		const log = []
		const channel = fakeChannel()
		const call = channel.call
		channel.call = (id, verb, args) => (verb === 'scratch-delete' && log.push('rm held'), call(id, verb, args))
		const env = await exchangeEnv(t, {local, channel})
		await t.test(local ? 'local' : 'joined', async (s) => {
			await watchSyncs(s, (path) => void log.push(`sync ${path}`))
			watchFs(s, 'rename', (_from, to) => void log.push(`rename ${to}`))
			watchFs(s, 'rm', (path) => void log.push(`rm ${path}`))
			await env.exchange()
		})
		const removed = log.indexOf(`rm ${env.files[0]}`)
		const dropped = log.indexOf(local ? `rm ${heldDir(env)}` : 'rm held')
		assert.ok(removed >= 0 && dropped > removed)
		if (local) for (const dir of [heldDir(env), dirname(heldDir(env))]) assert.ok(log.slice(0, removed).includes(`sync ${dir}`), dir)
		for (const file of env.files) {
			const at = log.indexOf(`rename ${file}`)
			assert.ok(at > removed && log.slice(at, dropped).includes(`sync ${dirname(file)}`), file)
		}
	}
})

test('a folder that fails to flush stops the exchange unless flushing is unsupported', async (t) => {
	for (const [pick, kept] of [[heldDir, 0], [(env) => dirname(heldDir(env)), 0], [(env) => dirname(env.files[0]), 4]]) {
		const env = await exchangeEnv(t, {local: true})
		await t.test('EIO', async (s) => {
			await watchSyncs(s, (path) => {
				if (path === pick(env)) throw fsError('EIO')
			})
			await assert.rejects(env.exchange(), /EIO/)
		})
		assertSameBytes(env.now(), env.before)
		assert.equal(existsSync(heldDir(env)) ? readdirSync(heldDir(env)).length : 0, kept)
	}
	for (const code of ['EINVAL', 'ENOTSUP']) {
		const env = await exchangeEnv(t, {local: true})
		await t.test(code, async (s) => {
			await watchSyncs(s, (path) => {
				if (!path.includes('.qcow2') && !path.endsWith('.part')) throw fsError(code)
			})
			assert.equal(await env.exchange(), true)
		})
		assertSameBytes(env.now(), env.after)
	}
})

test('every scratch step a manager offers names its kind of guest', async (t) => {
	const guests = (steps) => [...new Set(steps.filter((one) => one.machineId === 'scratch').map((one) => one.guest))]
	const vm = await moveEnv(t)
	assert.deepEqual(guests((await vm.machines.movePlan(vm.input())).scratchSteps), ['vms'])
	await vm.move(DEST)
	assert.deepEqual(guests(vm.g.held[0].scratchProposal.steps), ['vms'])
	const ct = await containerEnv(t, {onServer: true})
	assert.deepEqual(guests((await ct.containers.movePlan(ct.input)).scratchSteps), ['containers'])
	const swap = await exchangeEnv(t)
	await swap.exchange()
	assert.deepEqual(guests(swap.held[0].steps), ['vms'])
	const made = await createEnv(t)
	await made.create()
	assert.deepEqual(guests(made.g.held[0].scratchProposal.steps), ['vms'])
})

test('an ISO create clears its scratch image before it finishes its job', async (t) => {
	for (const local of [true, false]) {
		const env = await createEnv(t, {local, kind: 'iso', hostId: null})
		let atFinish
		const finish = env.g.gate.finish
		env.g.gate.finish = async () => {
			atFinish = await env.left()
			return finish()
		}
		assert.equal((await env.create()).errorMessage, undefined)
		assert.deepEqual(atFinish, [])
	}
})

test('osImages reports a download made for one scratch attempt', async (t) => {
	for (const local of [true, false]) {
		let open
		const held = new Promise((resolve) => (open = resolve))
		const env = await createEnv(t, {local, before: () => held})
		const image = async () => (await env.machines.procedures['machines.osImages'].run())[0]
		assert.equal((await image()).state, 'available')
		await env.start()
		try {
			const row = await until(async () => {
				const now = await image()
				return now.state === 'downloading' && now
			}, 2000)
			assert.equal(row.downloadProgress, 0)
		} finally {
			open()
			await until(() => env.g.finished)
		}
	}
})

test('an exchange finds out before uploading that joined scratch can’t verify copies', async (t) => {
	const unsupported = fakeChannel()
	const call = unsupported.call
	unsupported.call = async (id, verb, args) => (verb === 'scratch-hash' ? {sha256: '0'.repeat(64), flushed: false} : call(id, verb, args))
	const vague = fakeChannel()
	const plain = vague.call
	vague.call = async (id, verb, args) => (verb === 'scratch-hash' ? {ok: true} : plain(id, verb, args))
	for (const channel of [fakeChannel({old: [HOLD]}), unsupported, vague]) {
		const env = await exchangeEnv(t, {channel})
		await assert.rejects(env.exchange(), (error) => {
			assert.equal(error.code, 'PRECONDITION_FAILED')
			assert.match(error.message, /connector update/)
			assert.match(error.message, /system/)
			return true
		})
		assert.equal(channel.verbs().includes('scratch-write'), false)
		assert.deepEqual(channel.streams, [])
		assertSameBytes(env.now(), env.before)
	}
})
