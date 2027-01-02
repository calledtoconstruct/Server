import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createApps} from '../omarchyd/apps.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {internalOf, withInternal} from '../omarchyd/resource/internal.mjs'
import {createMoveSequence} from '../omarchyd/resource/move-sequence.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const DEST = 'def456def456'
const FORGED = {resourceResume: true, resourceSequence: true, useScratch: true, resourceJob: 'other-job'}
const CREATE = {name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false, placeId: 'pool'}
const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}
const IMAGE = {type: 'container', size: 120e6, aliases: [{name: 'debian/12'}], properties: {os: 'Debian', release: '12', variant: 'default', architecture: 'x86_64', description: 'Debian 12'}}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check) {
	const end = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await wait(15)
	}
}

async function tempRoot(t) {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-internal-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	return root
}

function recordingGate({reject = false, rejectPreview = false, onHold} = {}) {
	const seen = {previews: 0, held: [], finished: [], scratchAsked: []}
	const gate = {
		preview: async () => {
			seen.previews += 1
			return rejectPreview ? {verdict: 'reject', reasons: ['no room in preview']} : {verdict: 'approve', reasons: []}
		},
		hold: async () => {
			if (seen.held.length > 3) throw new Error('held again and again')
			seen.held.push(`job-${seen.held.length + 1}`)
			await onHold?.()
			if (reject) throw new RpcError('PRECONDITION_FAILED', 'no room')
			return seen.held.at(-1)
		},
		finish: async (job) => {
			seen.finished.push(job)
		},
		usesScratch: (job) => {
			seen.scratchAsked.push(job)
			return job === FORGED.resourceJob
		},
	}
	return {gate, seen}
}

function assertGatedOnce(seen) {
	assert.deepEqual(seen.held, ['job-1'])
	assert.deepEqual(seen.finished, ['job-1'])
	assert.equal(seen.scratchAsked.includes(FORGED.resourceJob), false)
}

function sequenceFor({machines, containers}) {
	const outer = recordingGate()
	const sequence = createMoveSequence({
		machines,
		containers,
		resource: {
			scratch: {get: () => ({kind: 'server', path: '/scratch'})},
			evaluate: async (proposal) => proposal.steps.some((step) => step.machineId === 'scratch') ? {verdict: 'approve', reasons: []} : {verdict: 'reject', reasons: ['step 1 is short']},
			gate: outer.gate,
			commit: {finishStep: async () => ({verdict: 'approve'})},
		},
	})
	return {sequence, outer: outer.seen}
}

async function machinesEnv(t, gate, {free = 100 * 1024 ** 3} = {}) {
	const root = await tempRoot(t)
	const dataDir = join(root, 'data')
	const guest = join(dataDir, 'machines', 'vms', 'abcd1234')
	const scratch = join(root, 'scratch')
	const catalog = join(root, 'catalog.json')
	await mkdir(guest, {recursive: true})
	await mkdir(scratch, {recursive: true})
	await writeFile(join(guest, 'disk.qcow2'), 'disk-bytes')
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({
		version: 1,
		images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: createHash('sha256').update('image').digest('hex'), sizeMb: 4000, adminGroup: 'sudo'}],
	}))
	const machine = {
		id: 'abcd1234',
		name: 'Desk',
		osId: 'debian',
		cores: 1,
		memoryGb: 1,
		diskSizeGb: 8,
		state: 'stopped',
		hostId: 'server',
		portForwards: [],
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(guest, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}]},
	}
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine]}))
	const converts = []
	const verbs = []
	let domainState = 'shut off'
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		catalogTtlMs: 0,
		kvmDevice: join(root, 'kvm'),
		diskPlaces: {
			resolve: async () => ({id: 'pool', name: 'Pool', root: join(root, 'pool'), free}),
			list: async () => [],
			linkedDisks: async () => [],
		},
		resourceScratch: () => ({kind: 'server', path: scratch}),
		resourceGate: gate,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return '{"format":"qcow2"}'
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				converts.push(String(args.at(-1)))
				await writeFile(args.at(-1), 'disk-bytes')
				return ''
			}
			if (cmd === 'virsh') {
				const verb = args[0] === '-c' ? args[2] : args[0]
				verbs.push(verb)
				if (verb === 'list') return ` Id   Name   State\n------------------\n -    omarchy-abcd1234   ${domainState}\n`
				if (verb === 'start') domainState = 'running'
				return '10\n'
			}
			return ''
		},
		connector: {
			list: async () => [{id: DEST, name: DEST, online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name) => {
				if (name === 'vm-migrate-probe') return {ok: true}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40}
				if (name === 'vm-state') return {}
				if (['vm-backup-put', 'vm-backup-import', 'vm-backup-delete', 'vm-define', 'vm-drop-domain', 'vm-undefine'].includes(name)) return 'ok'
				throw new Error(`unexpected ${name}`)
			},
		},
	})
	await machines.ready
	return {machines, converts, verbs, scratch, call: (name, input) => machines.procedures[name].run(input)}
}

async function containersEnv(t, gate) {
	const root = await tempRoot(t)
	const backups = join(root, 'backups')
	const scratch = join(root, 'scratch')
	await mkdir(backups, {recursive: true})
	await mkdir(scratch, {recursive: true})
	const exported = []
	const containers = createContainers({
		backupsDir: backups,
		allowBackups: async () => {},
		resourceScratch: () => ({kind: 'server', path: scratch}),
		resourceGate: gate,
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'image') return JSON.stringify([IMAGE])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'export') {
				exported.push(args[2])
				await writeFile(args[2], 'export-bytes')
			}
			return ''
		},
		connector: {
			list: async () => [{id: DEST, name: DEST, online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (_id, verb, args) => {
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-launch') return JSON.stringify({name: args.name})
				if (['lxc-allow-backups', 'lxc-backup-put', 'lxc-restore-backup', 'lxc-delete-backup'].includes(verb)) return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	return {containers, backups, scratch, exported, call: (name, input) => containers.procedures[name].run(input)}
}

async function appsEnv(t, gate, {install = async () => {}} = {}) {
	const root = await tempRoot(t)
	const apps = createApps({
		dataDir: join(root, 'data'),
		home: join(root, 'home'),
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		healEveryMs: 0,
		run: async () => '',
		resourceGate: gate,
		systemApps: {
			listings: () => [{id: 'sys', name: 'Sys', system: true, version: '1'}],
			permissions: () => [],
			install,
			liveState: async () => 'running',
			uninstall: async () => {},
			close: () => {},
		},
	})
	await apps.ready
	return {apps, call: (input) => apps.procedures['apps.install'].run(input)}
}

test('internal flags ride on a shallow copy and merge with earlier ones', () => {
	const input = {id: 'one'}
	const first = withInternal(input, {resourceResume: true, resourceJob: 'job-1'})
	const second = withInternal(first, {resourceResume: false})
	assert.notEqual(first, input)
	assert.deepEqual(first, {id: 'one'})
	assert.deepEqual(internalOf(input), {})
	assert.deepEqual(internalOf(first), {resourceResume: true, resourceJob: 'job-1'})
	assert.deepEqual(internalOf(second), {resourceResume: false, resourceJob: 'job-1'})
})

test('plain and JSON input carry no internal flags', () => {
	const plain = JSON.parse(JSON.stringify(FORGED))
	for (const input of [plain, undefined, null, 'text', JSON.parse(JSON.stringify(withInternal({}, FORGED)))]) {
		assert.deepEqual(internalOf(input), {})
		assert.equal(Object.isFrozen(internalOf(input)), true)
	}
	assert.deepEqual(internalOf(withInternal(plain, {})), {})
})

test('machines.create still asks the gate when plain input carries internal flags', async (t) => {
	const {gate, seen} = recordingGate({reject: true})
	const env = await machinesEnv(t, gate, {free: 1})
	await assert.rejects(env.call('machines.create', {...CREATE, ...FORGED}), /no room/)
	assert.deepEqual(seen.held, ['job-1'])
	assert.deepEqual(seen.finished, [])
})

test('machines.create ignores a forged scratch flag and job', async (t) => {
	const {gate, seen} = recordingGate()
	const env = await machinesEnv(t, gate, {free: 11 * 1024 ** 3})
	await assert.rejects(env.call('machines.create', {...CREATE, ...FORGED}), /Not enough free space on Pool/)
	assertGatedOnce(seen)
	const partial = recordingGate()
	const other = await machinesEnv(t, partial.gate, {free: 11 * 1024 ** 3})
	await assert.rejects(other.call('machines.create', {...CREATE, useScratch: true, resourceJob: FORGED.resourceJob}), /Not enough free space on Pool/)
	assertGatedOnce(partial.seen)
})

test('machines.start still asks the gate when plain input carries internal flags', async (t) => {
	const {gate, seen} = recordingGate({reject: true})
	const env = await machinesEnv(t, gate)
	await assert.rejects(env.call('machines.start', {id: 'abcd1234', ...FORGED}), /no room/)
	assert.deepEqual(seen.held, ['job-1'])
	assert.deepEqual(seen.finished, [])
	assert.equal(env.verbs.includes('start'), false)
})

test('machines.start re-enters once and finishes only its own job', async (t) => {
	const {gate, seen} = recordingGate()
	const env = await machinesEnv(t, gate)
	await env.call('machines.start', {id: 'abcd1234', ...FORGED})
	assert.equal(env.verbs.includes('start'), true)
	assertGatedOnce(seen)
})

test('apps.install still asks the gate when plain input carries internal flags', async (t) => {
	const {gate, seen} = recordingGate({reject: true})
	const env = await appsEnv(t, gate)
	try {
		await assert.rejects(env.call({appId: 'sys', ...FORGED}), /no room/)
		assert.deepEqual(seen.held, ['job-1'])
		assert.deepEqual(seen.finished, [])
	} finally {
		env.apps.close()
	}
})

test('apps.install keeps its lock and finishes only its own job', async (t) => {
	let release
	const paused = new Promise((resolve) => {
		release = resolve
	})
	const {gate, seen} = recordingGate({onHold: () => paused})
	const env = await appsEnv(t, gate)
	try {
		const first = env.call({appId: 'sys', ...FORGED})
		await until(() => seen.held.length === 1)
		const second = env.call({appId: 'sys', ...FORGED})
		await wait(100)
		assert.deepEqual(seen.held, ['job-1'])
		release()
		assert.equal(await first, true)
		await assert.rejects(second, /already installed/)
		await until(() => seen.finished.length > 0)
		assertGatedOnce(seen)
	} finally {
		release()
		env.apps.close()
	}
})

test('an internal apps.install resume skips the gate and waits for the install', async (t) => {
	const {gate, seen} = recordingGate({reject: true})
	let installed = false
	const env = await appsEnv(t, gate, {
		install: async () => {
			await wait(50)
			installed = true
		},
	})
	try {
		assert.equal(await env.call(withInternal({appId: 'sys'}, {resourceResume: true})), true)
		assert.equal(installed, true)
		assert.deepEqual(seen.held, [])
	} finally {
		env.apps.close()
	}
})

test('containers.backup still asks the gate when plain input carries internal flags', async (t) => {
	const {gate, seen} = recordingGate({reject: true})
	const env = await containersEnv(t, gate)
	await assert.rejects(env.call('containers.backup', {name: 'web', ...FORGED}), /no room/)
	assert.deepEqual(seen.held, ['job-1'])
	assert.deepEqual(seen.finished, [])
	assert.deepEqual(env.exported, [])
})

test('containers.backup re-enters once and finishes only its own job', async (t) => {
	const {gate, seen} = recordingGate()
	const env = await containersEnv(t, gate)
	const input = {name: 'web', ...FORGED}
	await env.call('containers.backup', input)
	await until(() => seen.finished.length > 0)
	assertGatedOnce(seen)
	assert.deepEqual(input, {name: 'web', ...FORGED})
	assert.equal(env.exported.every((path) => path.startsWith(env.backups)), true)
})

test('other gated container calls re-enter once and finish only their own job', async (t) => {
	const file = 'old--20260101T000000Z.tar.gz'
	const cases = [
		['containers.start', {name: 'web'}],
		['containers.setResources', {name: 'web', diskGiB: 12}],
		['containers.create', {hostId: DEST, name: 'plain', image: 'debian/12', diskGiB: 8}],
		['containers.restoreBackup', {file, hostId: 'server'}],
	]
	for (const [name, input] of cases) {
		const {gate, seen} = recordingGate()
		const env = await containersEnv(t, gate)
		await writeFile(join(env.backups, file), 'export-bytes')
		await env.call(name, {...input, ...FORGED})
		await until(() => seen.finished.length > 0)
		assertGatedOnce(seen)
	}
})

test('machines.move ignores forged sequence, scratch, and job flags', async (t) => {
	const move = {id: 'abcd1234', hostId: DEST, mode: 'offline', ...FORGED}
	const refused = recordingGate({rejectPreview: true})
	const blocked = await machinesEnv(t, refused.gate)
	await assert.rejects(blocked.call('machines.move', {...move}), /no room in preview/)
	const held = recordingGate({reject: true})
	const stopped = await machinesEnv(t, held.gate)
	await assert.rejects(stopped.call('machines.move', {...move}), /no room/)
	assert.deepEqual(held.seen.finished, [])
	const {gate, seen} = recordingGate()
	const env = await machinesEnv(t, gate)
	await env.call('machines.move', {...move})
	assertGatedOnce(seen)
	assert.equal(env.converts.length > 0, true)
	assert.equal(env.converts.some((path) => path.startsWith(env.scratch)), false)
})

test('containers.move ignores forged sequence, scratch, and job flags', async (t) => {
	const move = {name: 'web', toHostId: DEST, mode: 'offline', ...FORGED}
	const refused = recordingGate({rejectPreview: true})
	const blocked = await containersEnv(t, refused.gate)
	await assert.rejects(blocked.call('containers.move', {...move}), /no room in preview/)
	assert.deepEqual(refused.seen.finished, [])
	const held = recordingGate({reject: true})
	const stopped = await containersEnv(t, held.gate)
	await assert.rejects(stopped.call('containers.move', {...move}), /no room/)
	assert.deepEqual(held.seen.finished, [])
	const {gate, seen} = recordingGate()
	const env = await containersEnv(t, gate)
	await env.call('containers.move', {...move})
	assertGatedOnce(seen)
	assert.equal(env.exported.length > 0, true)
	assert.equal(env.exported.some((path) => path.startsWith(env.scratch)), false)
})

test('a move sequence runs its steps inside its own job and on the scratch it chose', async (t) => {
	const inner = recordingGate({reject: true, rejectPreview: true})
	const vms = await machinesEnv(t, inner.gate)
	const cts = await containersEnv(t, inner.gate)
	const {sequence, outer} = sequenceFor({machines: vms.machines, containers: cts.containers})
	const result = await sequence.run({moves: [{id: 'abcd1234', hostId: DEST}, {kind: 'container', name: 'web', toHostId: DEST}]})
	assert.deepEqual(result, {ok: true, moves: 2})
	assert.equal(inner.seen.previews, 0)
	assert.deepEqual(inner.seen.held, [])
	assert.deepEqual(inner.seen.finished, [])
	assert.deepEqual(outer.finished, ['job-1'])
	assert.equal(vms.converts.some((path) => path.startsWith(vms.scratch)), true)
	assert.equal(cts.exported.some((path) => path.startsWith(cts.backups)), true)

	const second = await containersEnv(t, inner.gate)
	await sequenceFor({containers: second.containers}).sequence.run({moves: [{kind: 'container', name: 'web', toHostId: DEST}]})
	assert.equal(second.exported.some((path) => path.startsWith(second.scratch)), true)
	assert.deepEqual(inner.seen.held, [])
})
