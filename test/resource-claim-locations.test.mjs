import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'
import {createDiskPlaces} from '../omarchyd/disk-places.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import * as factsApi from '../omarchyd/resource/facts.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const DEST = 'def456def456'
const BACKUP = '100-alpine-20260101-000000'
const FAR_BACKUP = '103-far-20260101-000000'
const FILE = 'old--20260101T000000Z.tar.gz'
const CREATE = {name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false}
const SWAP = {firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'}
const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}
const IMAGE = {type: 'container', size: 120e6, aliases: [{name: 'debian/12'}], properties: {os: 'Debian', release: '12', variant: 'default', architecture: 'x86_64', description: 'Debian 12'}}
const LAYOUT = {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]}

async function tempRoot(t) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'resource-at-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	return root
}

const places = (proposal) => (proposal.steps ?? [proposal]).flatMap((step) => [...(step.claims ?? []), ...(step.releases ?? [])].filter((row) => row.resource === 'disk').map((row) => row.at ?? null))

function recordingGate() {
	const seen = {held: [], previewed: [], shared: []}
	const state = {rejectPlain: false, shares: false}
	const gate = {
		preview: async (proposal) => {
			seen.previewed.push(proposal)
			return state.rejectPlain ? {verdict: 'reject', reasons: ['short']} : {verdict: 'approve', reasons: []}
		},
		hold: async (proposal) => {
			seen.held.push(proposal)
			throw new RpcError('PRECONDITION_FAILED', 'reached the gate')
		},
		finish: async () => {},
		scratchSharesPool: async (proposal) => {
			seen.shared.push(proposal)
			return state.shares
		},
	}
	return {gate, seen, state}
}

async function machinesEnv(t, {gate = recordingGate().gate, scratch = false, bothOnPool = false} = {}) {
	const root = await tempRoot(t)
	const dataDir = join(root, 'data')
	const base = join(dataDir, 'machines')
	const vms = join(base, 'vms')
	const home = join(root, 'Home')
	const backups = join(home, 'Backups', 'Machines')
	const pool = join(root, 'pool')
	const placed = join(pool, '.modc-machines')
	const catalog = join(root, 'catalog.json')
	await mkdir(join(backups, BACKUP), {recursive: true})
	await mkdir(join(root, 'scratch'))
	await mkdir(join(placed, 'aaaaaaaa'), {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({
		version: 1,
		images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: createHash('sha256').update('image').digest('hex'), sizeMb: 1, adminGroup: 'sudo'}],
	}))
	const rows = [['aaaaaaaa', 'One', 101, 'server'], ['bbbbbbbb', 'Two', 102, 'server'], ['cccccccc', 'Far', 103, DEST]].map(([id, name, vmid, hostId]) => ({id, name, vmid, osId: 'debian', cores: 1, memoryGb: 1, memoryMb: 256, diskSizeGb: 1, state: 'stopped', hostId, portForwards: [], layout: LAYOUT}))
	for (const row of rows) await mkdir(join(vms, row.id), {recursive: true})
	await writeFile(join(placed, 'aaaaaaaa', 'disk.qcow2'), 'One')
	await symlink(join(placed, 'aaaaaaaa', 'disk.qcow2'), join(vms, 'aaaaaaaa', 'disk.qcow2'))
	if (bothOnPool) {
		await mkdir(join(placed, 'bbbbbbbb'))
		await writeFile(join(placed, 'bbbbbbbb', 'disk.qcow2'), 'Two')
		await symlink(join(placed, 'bbbbbbbb', 'disk.qcow2'), join(vms, 'bbbbbbbb', 'disk.qcow2'))
	} else await writeFile(join(vms, 'bbbbbbbb', 'disk.qcow2'), 'Two')
	await writeFile(join(base, 'machines.json'), JSON.stringify({machines: rows}))
	await writeFile(join(backups, BACKUP, 'machine.json'), JSON.stringify({format: 1, sourceId: 'gonevm01', createdAt: 1000, notes: '', live: false, disks: ['disk0'], machine: {id: 'gonevm01', name: 'Alpine', vmid: 100, osId: 'testos-amd64', cores: 1, memoryGb: 1, memoryMb: 1024, diskSizeGb: 1, layout: LAYOUT}}))
	await writeFile(join(backups, BACKUP, 'disk0.qcow2'), 'disk')
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		catalogTtlMs: 0,
		fetchImpl: async () => {
			throw new Error('offline')
		},
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		diskPlaces: createDiskPlaces({systemDir: base, pools: async () => [{mounted: true, dir: pool, name: 'tank', kind: 'btrfs'}]}),
		resourceScratch: () => (scratch ? {kind: 'server', path: join(root, 'scratch')} : {kind: 'none'}),
		resourceGate: gate,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 1024 ** 3, 'actual-size': 1024 ** 3})
			if (cmd === 'virsh') {
				const verb = args[0] === '-c' ? args[2] : args[0]
				if (verb === 'list') return ' Id   Name   State\n------------------\n -    omarchy-aaaaaaaa   shut off\n'
				return '10\n'
			}
			return ''
		},
		connector: {
			list: async () => [{id: DEST, name: DEST, online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name) => {
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, threads: 4, memoryMb: 8192}
				if (name === 'vm-state') return {}
				if (name === 'vm-inspect') return {disks: [{file: 'disk.qcow2', virtualGb: 1, usedGb: 1}]}
				if (name === 'vm-backup-list') return [{id: FAR_BACKUP, name: 'Far', vmid: 103, sourceId: 'cccccccc', createdAt: 1000, sizeBytes: 4}]
				if (name === 'vm-backup-files') return {files: [{name: 'disk0.qcow2', size: 4}]}
				if (name === 'vm-migrate-probe') return {ok: true}
				return 'ok'
			},
		},
	})
	await machines.ready
	return {root, machines, vms, backups, pool, placed, images: join(base, 'images'), move: join(base, 'move'), call: (name, input) => machines.procedures[name].run(input)}
}

async function containersEnv(t, {gate, remote = false, scratch = false, storageDir} = {}) {
	const root = await tempRoot(t)
	const backups = join(root, 'backups')
	await mkdir(backups)
	await writeFile(join(backups, FILE), 'export-bytes')
	const containers = createContainers({
		backupsDir: backups,
		allowBackups: async () => {},
		resourceGate: gate,
		resourceScratch: () => (scratch ? {kind: 'server', path: join(root, 'scratch')} : {kind: 'none'}),
		...(storageDir ? {storageDir} : {}),
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify(remote ? [] : [WEB])
			if (args[0] === 'image') return JSON.stringify([IMAGE])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			return ''
		},
		connector: {
			list: async () => [{id: DEST, name: DEST, online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (_id, verb) => {
				if (verb === 'lxc-list') return JSON.stringify(remote ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	return {containers, backups, call: (name, input) => containers.procedures[name].run(input)}
}

async function held(env, g, name, input) {
	g.seen.held.length = 0
	await assert.rejects(env.call(name, input), /reached the gate/, name)
	return g.seen.held[0]
}

test('machine claims name the folder each operation writes', async (t) => {
	const g = recordingGate()
	const env = await machinesEnv(t, {gate: g.gate})
	const onPool = join(env.placed, 'aaaaaaaa')
	const cases = [
		['machines.create', CREATE, [env.images, env.vms]],
		['machines.create', {...CREATE, placeId: 'pool:btrfs:tank'}, [env.images, env.placed]],
		['machines.resizeDisk', {id: 'aaaaaaaa', diskId: 'disk0', sizeGb: 2}, [onPool]],
		['machines.resizeDisk', {id: 'bbbbbbbb', diskId: 'disk0', sizeGb: 2}, [join(env.vms, 'bbbbbbbb')]],
		['machines.backup', {id: 'aaaaaaaa'}, [env.backups]],
		['machines.restoreBackup', {backupId: BACKUP}, [env.vms]],
		['machines.restoreOrphaned', {id: 'gonevm01'}, [env.vms]],
		['machines.exchange', SWAP, [env.move, env.move, onPool, join(env.vms, 'bbbbbbbb'), onPool, join(env.vms, 'bbbbbbbb')]],
		['machines.move', {id: 'aaaaaaaa', hostId: DEST, mode: 'offline'}, [env.move, 'vms', onPool]],
	]
	for (const [name, input, want] of cases) assert.deepEqual(places(await held(env, g, name, input)), want, `${name} ${JSON.stringify(input)}`)
	assert.deepEqual(places(g.seen.previewed.at(-1)), [env.move, 'vms', onPool])
	const plan = await env.machines.movePlan({id: 'aaaaaaaa', hostId: DEST})
	assert.deepEqual(places({steps: plan.plainSteps}), [env.move, 'vms', onPool])
})

test('machine claims on a joined computer name the vms role', async (t) => {
	const g = recordingGate()
	const env = await machinesEnv(t, {gate: g.gate})
	const cases = [
		['machines.create', {...CREATE, hostId: DEST}, ['vms', 'vms']],
		['machines.resizeDisk', {id: 'cccccccc', diskId: 'disk0', sizeGb: 2}, ['vms']],
		['machines.backup', {id: 'cccccccc'}, ['vms']],
		['machines.restoreBackup', {backupId: FAR_BACKUP}, ['vms', 'vms']],
		['machines.move', {id: 'cccccccc', hostId: 'server', mode: 'offline'}, ['vms', env.vms, 'vms']],
	]
	for (const [name, input, want] of cases) assert.deepEqual(places(await held(env, g, name, input)), want, name)
})

test('scratch offers for machines keep their locations', async (t) => {
	const g = recordingGate()
	const env = await machinesEnv(t, {gate: g.gate, scratch: true})
	const onPool = join(env.placed, 'aaaaaaaa')
	const create = await held(env, g, 'machines.create', {...CREATE, placeId: 'pool:btrfs:tank'})
	assert.deepEqual(places(create.scratchProposal), [null, env.placed, null])
	const moved = [null, 'vms', onPool, null]
	assert.deepEqual(places((await held(env, g, 'machines.move', {id: 'aaaaaaaa', hostId: DEST, mode: 'offline'})).scratchProposal), moved)
	assert.deepEqual(places({steps: (await env.machines.movePlan({id: 'aaaaaaaa', hostId: DEST})).scratchSteps}), moved)
	g.state.rejectPlain = true
	const other = join(env.vms, 'bbbbbbbb')
	assert.deepEqual(places(await held(env, g, 'machines.exchange', SWAP)), [null, onPool, other, onPool, other, null])
})

test('an exchange refuses scratch on the same pool', async (t) => {
	const g = recordingGate()
	const env = await machinesEnv(t, {gate: g.gate, scratch: true})
	await held(env, g, 'machines.exchange', SWAP)
	assert.equal(g.seen.shared.length, 0)
	g.state.rejectPlain = true
	g.state.shares = true
	await assert.rejects(env.call('machines.exchange', SWAP), {code: 'PRECONDITION_FAILED', message: /same pool/})
	assert.equal(g.seen.held.length, 1)
})

test('an exchange compares scratch with the pool of its working copies', async (t) => {
	const g = recordingGate()
	g.state.rejectPlain = true
	let resource
	let scratchPool = '/dev/root'
	const gate = {...g.gate, scratchSharesPool: (proposal) => resource.gate.scratchSharesPool(proposal)}
	const env = await machinesEnv(t, {gate, scratch: true, bothOnPool: true})
	const scratch = join(env.root, 'scratch')
	resource = await createResourceService({dataDir: join(env.root, 'data'), home: env.root, unmountNas: async () => {}, readMounts: async () => `/dev/root / ext4 rw 0 0\n/dev/pool ${env.pool} btrfs rw 0 0\n${scratchPool} ${scratch} ext4 rw 0 0\n`})
	t.after(() => resource.requests.close())
	await resource.scratch.set({kind: 'server', path: scratch})
	for (const pool of ['/dev/root', '/dev/pool']) {
		scratchPool = pool
		await assert.rejects(env.call('machines.exchange', SWAP), {code: 'PRECONDITION_FAILED', message: /same pool/}, pool)
	}
	assert.equal(g.seen.held.length, 0)
	scratchPool = '/dev/other'
	assert.equal((await held(env, g, 'machines.exchange', SWAP)).steps[0].operation, 'scratch.write')
})

test('a create on a pool is judged by that pool', async (t) => {
	let resource
	const gate = {hold: (proposal) => resource.gate.hold(proposal), finish: (id) => resource.gate.finish(id), usesScratch: () => false}
	const env = await machinesEnv(t, {gate})
	resource = await createResourceService({dataDir: join(env.root, 'data'), home: env.root, unmountNas: async () => {}, readMounts: async () => `/dev/root / ext4 rw 0 0\n/dev/pool ${env.pool} btrfs rw 0 0\n`})
	t.after(() => resource.requests.close())
	await resource.buffers.set({disk: {fixed: 1024 ** 6}, memory: {fixed: 1}})
	await assert.rejects(env.call('machines.create', {...CREATE, placeId: 'pool:btrfs:tank'}), /disk is short/)
	assert.equal(resource.facts.snapshot().machines.server.pools[env.placed].pool, 'server:/dev/pool')
})

test('container claims name the incus storage and the backups folder', async (t) => {
	const g = recordingGate()
	const store = '/var/lib/incus/storage-pools/default'
	const env = await containersEnv(t, {gate: g.gate, scratch: true, storageDir: async () => store})
	const move = {name: 'web', toHostId: DEST, mode: 'offline'}
	const cases = [
		['containers.create', {name: 'plain', image: 'debian/12', diskGiB: 8}, [store, store]],
		['containers.setResources', {name: 'web', diskGiB: 12}, [store]],
		['containers.backup', {name: 'web'}, [env.backups]],
		['containers.restoreBackup', {file: FILE, hostId: 'server'}, [store]],
		['containers.move', move, [env.backups, 'containers', store]],
	]
	for (const [name, input, want] of cases) assert.deepEqual(places(await held(env, g, name, input)), want, name)
	const moved = [null, 'containers', store, null]
	assert.deepEqual(places(g.seen.held[0].scratchProposal), moved)
	assert.deepEqual(places(g.seen.previewed.at(-1)), [env.backups, 'containers', store])
	const plan = await env.containers.movePlan(move)
	assert.deepEqual(places({steps: plan.plainSteps}), [env.backups, 'containers', store])
	assert.deepEqual(places({steps: plan.scratchSteps}), moved)
})

test('container claims use the default disk when incus storage is unknown', async (t) => {
	const g = recordingGate()
	for (const storageDir of [undefined, async () => '', async () => {
		throw new Error('no incus')
	}]) {
		const env = await containersEnv(t, {gate: g.gate, storageDir})
		assert.deepEqual(places(await held(env, g, 'containers.setResources', {name: 'web', diskGiB: 12})), [null])
	}
})

test('container claims on a joined computer name the containers role', async (t) => {
	const g = recordingGate()
	const env = await containersEnv(t, {gate: g.gate, remote: true, storageDir: async () => '/srv/incus'})
	const cases = [
		['containers.create', {hostId: DEST, name: 'plain', image: 'debian/12', diskGiB: 8}, ['containers', 'containers']],
		['containers.setResources', {name: 'web', hostId: DEST, diskGiB: 12}, ['containers']],
		['containers.backup', {name: 'web', hostId: DEST}, ['containers']],
		['containers.move', {name: 'web', hostId: DEST, toHostId: 'server', mode: 'offline'}, ['containers', '/srv/incus', 'containers']],
	]
	for (const [name, input, want] of cases) assert.deepEqual(places(await held(env, g, name, input)), want, name)
})

test('incus storage is found without asking incus', async (t) => {
	const root = await tempRoot(t)
	const none = async () => '/dev/root / ext4 rw 0 0\n'
	assert.equal(await factsApi.incusStorageDir({root, readMounts: none}), '')
	await mkdir(join(root, 'storage-pools', 'default'), {recursive: true})
	assert.equal(await factsApi.incusStorageDir({root, readMounts: none}), join(root, 'storage-pools', 'default'))
	await rm(join(root, 'storage-pools', 'default'), {recursive: true})
	const fast = join(root, 'storage-pools', 'fast')
	const mounted = async () => `/dev/root / ext4 rw 0 0\ntank ${fast} zfs rw 0 0\ntank/c ${fast}/containers/web zfs rw 0 0\n`
	assert.equal(await factsApi.incusStorageDir({root, readMounts: mounted}), fast)
	assert.equal(await factsApi.incusStorageDir({root, readMounts: async () => `${await mounted()}/dev/x ${join(root, 'storage-pools', 'slow')} ext4 rw 0 0\n`}), '')
})
