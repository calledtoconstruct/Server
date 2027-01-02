import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createApps} from '../omarchyd/apps.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {likeKindClaims} from '../omarchyd/resource/claims.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const DEST = 'def456def456'
const BACKUP = '100-alpine-20260101-000000'
const FILE = 'old--20260101T000000Z.tar.gz'
const CREATE = {name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false}
const SWAP = {firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'}
const MOVE = {name: 'web', toHostId: DEST, mode: 'offline'}
const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}
const LAYOUT = {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check) {
	const end = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await wait(10)
	}
}

function soon(promise) {
	let timer
	const late = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('blocked behind a queued request')), 1500)
	})
	return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

function latch() {
	let open
	const closed = new Promise((resolve) => {
		open = resolve
	})
	return {closed, open}
}

async function tempRoot(t, before) {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-locks-'))
	t.after(async () => {
		before?.()
		await rm(root, {recursive: true, force: true})
	})
	return root
}

function waitingGate(t) {
	const turn = latch()
	t.after(turn.open)
	const seen = {held: [], finished: []}
	const state = {refuseLater: true, adoptable: null}
	const gate = {
		preview: async () => ({verdict: 'approve', reasons: []}),
		hold: async (proposal) => {
			const id = `job-${seen.held.length + 1}`
			seen.held.push({id, proposal})
			if (id === 'job-1') await turn.closed
			else if (state.refuseLater) throw new RpcError('PRECONDITION_FAILED', 'reached the gate')
			return id
		},
		finish: async (job) => {
			seen.finished.push(job)
		},
		usesScratch: () => false,
		adoptable: () => state.adoptable,
	}
	const start = async (call) => {
		const pending = call()
		pending.catch(() => {})
		await until(() => seen.held.length === 1)
		return {pending}
	}
	return {gate, seen, state, start, go: turn.open}
}

async function queuedService(t) {
	const root = await tempRoot(t)
	await writeFile(join(root, 'resource-ledger.json'), JSON.stringify({promises: [], jobs: [{id: 'ahead', state: 'running', stepIndex: 0, machineId: 'server', steps: [{operation: 'vm.create', machineId: 'server', claims: [], releases: []}]}]}))
	const resource = await createResourceService({
		dataDir: root,
		home: root,
		unmountNas: async () => {},
		listAgents: async () => [{id: DEST, online: true, metrics: {disks: [{mount: '/', total: 1024 ** 4, used: 0}], mem: {total: 1024 ** 4, used: 0}}}],
	})
	t.after(() => resource.requests.close())
	const serve = async (procedures) => {
		await resource.requests.serve(procedures, (userId) => ({userId, role: 'owner'}))
		return (name, input) => soon(procedures[name].run(input, {req: {}, res: {}, auth: {userId: 'owner', role: 'owner'}}))
	}
	return {resource, serve}
}

async function machinesEnv(t, gate, {scratch = null} = {}) {
	const root = await tempRoot(t)
	const dataDir = join(root, 'data')
	const home = join(root, 'Home')
	const catalog = join(root, 'catalog.json')
	const disk = (id) => join(dataDir, 'machines', 'vms', id, 'disk.qcow2')
	const backupDir = join(home, 'Backups', 'Machines', BACKUP)
	await mkdir(backupDir, {recursive: true})
	await mkdir(join(root, 'scratch'))
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({
		version: 1,
		images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: createHash('sha256').update('image').digest('hex'), sizeMb: 1, adminGroup: 'sudo'}],
	}))
	const rows = [['aaaaaaaa', 'One', 101], ['bbbbbbbb', 'Two', 102]].map(([id, name, vmid]) => ({id, name, vmid, osId: 'debian', cores: 1, memoryGb: 1, memoryMb: 256, diskSizeGb: 1, state: 'stopped', hostId: 'server', portForwards: [], layout: LAYOUT}))
	for (const row of rows) {
		await mkdir(join(dataDir, 'machines', 'vms', row.id), {recursive: true})
		await writeFile(disk(row.id), row.name)
	}
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: rows}))
	await writeFile(join(backupDir, 'machine.json'), JSON.stringify({format: 1, sourceId: 'gonevm01', createdAt: 1000, notes: '', live: false, disks: ['disk0'], machine: {id: 'gonevm01', name: 'Alpine', vmid: 100, osId: 'testos-amd64', cores: 1, memoryGb: 1, memoryMb: 1024, diskSizeGb: 1, layout: LAYOUT}}))
	await writeFile(join(backupDir, 'disk0.qcow2'), 'disk')
	const state = {domain: 'shut off', pause: null, verbs: [], place: scratch ? {kind: 'server', path: join(root, 'scratch')} : {kind: 'none'}}
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		catalogTtlMs: 0,
		fetchImpl: async () => {
			throw new Error('offline')
		},
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		resourceScratch: () => state.place,
		resourceGate: gate,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 1024 ** 3, 'actual-size': 1024 ** 3})
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await state.pause
				await writeFile(args.at(-1), 'disk-bytes')
				return ''
			}
			if (cmd === 'virsh') {
				const verb = args[0] === '-c' ? args[2] : args[0]
				state.verbs.push(verb)
				if (verb === 'list') return ` Id   Name   State\n------------------\n -    omarchy-aaaaaaaa   ${state.domain}\n`
				return '10\n'
			}
			return ''
		},
		connector: {
			list: async () => [{id: DEST, name: DEST, online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name) => {
				state.verbs.push(name)
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, threads: 4, memoryMb: 8192}
				if (name === 'vm-state') return {}
				if (name === 'vm-backup-list') return []
				if (name === 'vm-migrate-probe') return {ok: true}
				return 'ok'
			},
		},
	})
	await machines.ready
	return {machines, state, disk, backupDir, call: (name, input) => machines.procedures[name].run(input)}
}

async function containersEnv(t, gate) {
	const root = await tempRoot(t)
	const backups = join(root, 'backups')
	await mkdir(backups)
	await writeFile(join(backups, FILE), 'export-bytes')
	const state = {joined: true, kept: new Map()}
	const containers = createContainers({
		backupsDir: backups,
		allowBackups: async () => {},
		resourceGate: gate,
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'export') await writeFile(args[2], 'export-bytes')
			return ''
		},
		connector: {
			list: async () => (state.joined ? [{id: DEST, name: DEST, online: true, allowed: {containers: true}, on: {containers: true}}] : []),
			releaseAbsentContainers: async (names, hostId) => {
				state.kept.set(hostId, [...names])
			},
			call: async (_id, verb) => {
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (['lxc-allow-backups', 'lxc-backup-put', 'lxc-restore-backup', 'lxc-delete-backup'].includes(verb)) return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	return {containers, state, call: (name, input) => containers.procedures[name].run(input)}
}

async function appsEnv(t, gate) {
	const root = await tempRoot(t, () => apps.close())
	const installed = []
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
			install: async (app) => {
				installed.push(app.id)
			},
			liveState: async () => 'running',
			uninstall: async () => {},
			close: () => {},
		},
	})
	await apps.ready
	return {apps, installed, call: (name, input) => apps.procedures[name].run(input)}
}

const MACHINE_CALLS = [
	['machines.create', CREATE],
	['machines.create', {...CREATE, name: 'Far', hostId: DEST}],
	['machines.start', {id: 'aaaaaaaa'}],
	['machines.resizeDisk', {id: 'aaaaaaaa', diskId: 'disk0', sizeGb: 2}],
	['machines.backup', {id: 'aaaaaaaa'}],
	['machines.restoreBackup', {backupId: BACKUP}],
	['machines.restoreOrphaned', {id: 'gonevm01'}],
	['machines.exchange', SWAP],
	['machines.move', {id: 'aaaaaaaa', hostId: DEST, mode: 'offline'}],
]
const CONTAINER_CALLS = [
	['containers.start', {name: 'web'}],
	['containers.setResources', {name: 'web', diskGiB: 12}],
	['containers.backup', {name: 'web'}],
	['containers.restoreBackup', {file: FILE, hostId: 'server'}],
	['containers.move', MOVE],
]

test('every gated call answers at once when queued and leaves nothing locked', async (t) => {
	const {resource, serve} = await queuedService(t)
	const vms = await machinesEnv(t, resource.gate)
	const cts = await containersEnv(t, resource.gate)
	const apps = await appsEnv(t, resource.gate)
	const call = await serve({...vms.machines.procedures, ...cts.containers.procedures, ...apps.apps.procedures})
	for (const [name, input] of [...MACHINE_CALLS, ...CONTAINER_CALLS, ['apps.install', {appId: 'sys'}]]) {
		const answer = await call(name, input)
		assert.equal(answer?.queued, true, name)
		assert.equal(resource.ledger.job(answer.jobId).resume.procedure, name)
		assert.equal((await call(name, input)).jobId, answer.jobId, name)
		assert.equal(apps.apps.importState('sys').done, true)
		await resource.gate.release(answer.jobId)
	}
	await call('containers.move', MOVE)
	await soon(cts.call('containers.list'))
	assert.deepEqual(cts.state.kept.get(DEST), [])
	await call('machines.restoreBackup', {backupId: BACKUP})
	await soon(vms.call('machines.deleteBackup', {backupId: BACKUP}))
	await call('containers.restoreBackup', {file: FILE, hostId: 'server'})
	await soon(cts.call('containers.deleteBackup', {file: FILE, hostId: 'server'}))
})

for (const [label, input] of [['this server', CREATE], ['a joined computer', {...CREATE, hostId: DEST}]]) {
	test(`a queued create on ${label} leaves the name free and checks it again`, async (t) => {
		const g = waitingGate(t)
		const env = await machinesEnv(t, g.gate)
		const {pending} = await g.start(() => env.call('machines.create', input))
		await assert.rejects(soon(env.call('machines.create', input)), /reached the gate/)
		g.state.refuseLater = false
		await soon(env.call('machines.create', input))
		g.go()
		await assert.rejects(pending, /already exists/)
		await until(() => g.seen.finished.length === 2)
		assert.deepEqual(g.seen.finished.sort(), ['job-1', 'job-3'])
		assert.equal((await env.call('machines.list')).filter((row) => row.name === 'Box').length, 1)
	})
}

test('a queued restore leaves the backup free and checks it again', async (t) => {
	const g = waitingGate(t)
	const env = await machinesEnv(t, g.gate)
	const {pending} = await g.start(() => env.call('machines.restoreBackup', {backupId: BACKUP}))
	await soon(env.call('machines.deleteBackup', {backupId: BACKUP}))
	g.go()
	await assert.rejects(pending, /doesn’t exist/)
	assert.deepEqual(g.seen.finished, ['job-1'])
})

test('a restore still holds its backup while it copies', async (t) => {
	const g = waitingGate(t)
	const env = await machinesEnv(t, g.gate)
	const pause = latch()
	t.after(pause.open)
	env.state.pause = pause.closed
	g.go()
	await env.call('machines.restoreBackup', {backupId: BACKUP})
	let deleted = false
	const deleting = env.call('machines.deleteBackup', {backupId: BACKUP}).finally(() => {
		deleted = true
	})
	await wait(80)
	assert.equal(deleted, false)
	pause.open()
	await deleting
	await until(() => g.seen.finished.length === 1)
})

test('a queued orphan restore leaves its backups free and checks them again', async (t) => {
	const g = waitingGate(t)
	const env = await machinesEnv(t, g.gate)
	const {pending} = await g.start(() => env.call('machines.restoreOrphaned', {id: 'gonevm01'}))
	await assert.rejects(soon(env.call('machines.restoreOrphaned', {id: 'gonevm01'})), /reached the gate/)
	await soon(env.call('machines.deleteOrphaned', {id: 'gonevm01'}))
	g.go()
	await assert.rejects(pending, /doesn’t exist/)
	assert.deepEqual(g.seen.finished, ['job-1'])
})

test('an orphan restore runs on the one job it was given', async (t) => {
	const g = waitingGate(t)
	const env = await machinesEnv(t, g.gate)
	g.go()
	const restored = await env.call('machines.restoreOrphaned', {id: 'gonevm01'})
	assert.ok(restored.id)
	await until(() => g.seen.finished.length === 1)
	assert.deepEqual(g.seen.held.map((row) => row.id), ['job-1'])
	assert.deepEqual(g.seen.finished, ['job-1'])
})

test('a queued exchange leaves both machines free and checks them again', async (t) => {
	const g = waitingGate(t)
	const env = await machinesEnv(t, g.gate)
	const {pending} = await g.start(() => env.call('machines.exchange', SWAP))
	await assert.rejects(soon(env.call('machines.exchange', SWAP)), /reached the gate/)
	await assert.rejects(soon(env.call('machines.resizeDisk', {id: 'bbbbbbbb', diskId: 'disk0', sizeGb: 2})), /reached the gate/)
	env.state.domain = 'running'
	g.go()
	await assert.rejects(pending, /Shut down both/)
	assert.deepEqual(g.seen.finished, ['job-1'])
	assert.equal(await readFile(env.disk('aaaaaaaa'), 'utf8'), 'One')
	env.state.domain = 'shut off'
	g.state.refuseLater = false
	assert.equal(await env.call('machines.exchange', SWAP), true)
	assert.equal(await readFile(env.disk('aaaaaaaa'), 'utf8'), 'Two')
})

test('a replayed exchange keeps the scratch its job recorded', async (t) => {
	const g = waitingGate(t)
	g.go()
	const env = await machinesEnv(t, g.gate, {scratch: true})
	const {steps} = likeKindClaims({guestBytes: 3, firstBytes: 3, secondBytes: 3, scratchBytes: 6})
	g.state.adoptable = {id: 'job-1', steps, usesScratch: true}
	assert.equal(await env.call('machines.exchange', SWAP), true)
	assert.equal(g.seen.held[0].proposal.steps[0].operation, 'scratch.write')
	assert.equal(await readFile(env.disk('aaaaaaaa'), 'utf8'), 'Two')
})

test('a queued container move leaves the container free and checks it again', async (t) => {
	const g = waitingGate(t)
	const env = await containersEnv(t, g.gate)
	const {pending} = await g.start(() => env.call('containers.move', MOVE))
	await assert.rejects(soon(env.call('containers.move', MOVE)), /reached the gate/)
	await env.call('containers.list')
	assert.deepEqual(env.state.kept.get(DEST), [])
	env.state.joined = false
	g.go()
	await assert.rejects(pending)
	assert.deepEqual(g.seen.finished, ['job-1'])
})

test('a queued container restore leaves the backup free', async (t) => {
	const g = waitingGate(t)
	const env = await containersEnv(t, g.gate)
	const {pending} = await g.start(() => env.call('containers.restoreBackup', {file: FILE, hostId: 'server'}))
	await soon(env.call('containers.deleteBackup', {file: FILE, hostId: 'server'}))
	g.go()
	await assert.rejects(pending)
	assert.deepEqual(g.seen.finished, ['job-1'])
})

test('a queued install leaves the app free and checks it again', async (t) => {
	const g = waitingGate(t)
	const env = await appsEnv(t, g.gate)
	const {pending} = await g.start(() => env.call('apps.install', {appId: 'sys'}))
	assert.equal(env.apps.importState('sys').done, true)
	await assert.rejects(soon(env.call('apps.install', {appId: 'sys'})), /reached the gate/)
	g.state.refuseLater = false
	assert.equal(await soon(env.call('apps.install', {appId: 'sys'})), true)
	g.go()
	await assert.rejects(pending, /already installed/)
	await until(() => g.seen.finished.length === 2)
	assert.deepEqual(g.seen.finished.sort(), ['job-1', 'job-3'])
	assert.deepEqual(env.installed, ['sys'])
})

test('a queued install is replayed and installed once', async (t) => {
	const {resource, serve} = await queuedService(t)
	const env = await appsEnv(t, resource.gate)
	const call = await serve({...env.apps.procedures})
	const {jobId} = await call('apps.install', {appId: 'sys'})
	await resource.gate.release('ahead')
	await until(() => resource.ledger.job(jobId).state === 'confirmed')
	assert.deepEqual(env.installed, ['sys'])
	assert.equal(resource.ledger.snapshot().jobs.length, 2)
})
