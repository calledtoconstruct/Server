import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'

import {readChunk} from '../omarchyd/appMove.mjs'
import {createApps} from '../omarchyd/apps.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createDiskPlaces} from '../omarchyd/disk-places.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import * as claims from '../omarchyd/resource/claims.mjs'
import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'
import {createRequests, GATED_PROCEDURES} from '../omarchyd/resource/requests.mjs'
import {gitArgv} from './git-nosign.mjs'

const GB = 1024 ** 3
const FAR = 'def456def456'
const OTHER = 'abc123abc123'
const BACKUP = '101-one-20260101-000000'
const OWNER = {auth: {userId: 'owner', role: 'owner'}}
const layout = (sizeGb = 10) => ({firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', ...(sizeGb ? {sizeGb} : {})}]})
const disk = (amount, at) => ({resource: 'disk', amount, ...(at ? {at} : {})})
const IMPORT = {path: '/Home/reefy.raw', name: 'Reefy', firmware: 'bios', cores: 1, memoryGb: 1, diskSizeGb: 8}

async function until(check) {
	const end = Date.now() + 5000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await wait(10)
	}
}

function latch(t) {
	let open
	const closed = new Promise((resolve) => {
		open = resolve
	})
	t.after(open)
	return {closed, open}
}

async function tempRoot(t, before) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'resource-gated-')))
	t.after(async () => {
		await before?.()
		await rm(root, {recursive: true, force: true})
	})
	return root
}

async function realGate(t, {free = 100 * GB} = {}) {
	const root = await tempRoot(t)
	const ledger = createLedger({file: join(root, 'resource-ledger.json')})
	await ledger.load()
	const state = {free}
	const seen = {held: [], finished: []}
	const located = new Set()
	const snap = () => {
		const reading = {capacity: 200 * GB, free: state.free}
		const pools = Object.fromEntries([...located].map((at) => [at, reading]))
		return {revision: 1, machines: Object.fromEntries(['server', FAR, OTHER].map((id) => [id, {id, state: 'current', resources: {disk: reading, memory: reading}, pools}]))}
	}
	const note = (proposal) => {
		for (const step of proposal.steps ?? [proposal]) for (const row of [...(step.claims ?? []), ...(step.releases ?? [])]) if (row.at) located.add(row.at)
	}
	const facts = {scan: async () => {}, scanAll: async () => {}, snapshot: snap}
	const requests = createRequests({ledger, facts, scratch: {get: () => ({kind: 'none'})}})
	t.after(() => requests.close())
	const gate = createGate({facts, ledger, requests, commit: createCommit({ledger, facts: snap, buffers: () => ({})}), evaluateOnly: (proposal, held) => evaluate(proposal, snap(), held ?? ledger.unfinished(), {})})
	requests.attach(gate)
	const watched = {
		...gate,
		preview: async (proposal) => {
			note(proposal)
			return gate.preview(proposal)
		},
		hold: async (proposal) => {
			note(proposal)
			seen.held.push(proposal)
			return gate.hold(proposal)
		},
		finish: async (job) => {
			seen.finished.push(job)
			return gate.finish(job)
		},
	}
	const serve = async (procedures) => {
		await requests.serve(procedures, (userId) => ({userId, role: 'owner'}))
		return (name, input) => procedures[name].run(input, {req: {}, res: {}, ...OWNER})
	}
	const ahead = () => gate.hold({operation: 'vm.create', machineId: 'server', claims: []})
	const jobs = () => ledger.snapshot().jobs
	return {gate: watched, real: gate, ledger, state, seen, serve, ahead, jobs}
}

const refused = (promise, operation) => assert.rejects(promise, (error) => {
	assert.equal(error.code, 'PRECONDITION_FAILED', error.message)
	assert.match(error.message, new RegExp(`${operation.replace('.', '\\.')}: disk is short`))
	return true
})

async function released(g) {
	await until(() => g.jobs().length > 0 && g.jobs().every((job) => job.state === 'confirmed'))
	assert.equal(g.seen.held.length, 1)
	assert.equal(g.seen.finished.length, 1)
}

const stillHeld = async (g) => {
	await wait(80)
	assert.deepEqual(g.jobs().map((job) => job.state), ['running'])
}

async function machinesEnv(t, gate, {hostId = 'server', storedOn = null, sizeGb = 10, system = false} = {}) {
	const root = await tempRoot(t)
	const dataDir = join(root, 'data')
	const base = join(dataDir, 'machines')
	const vms = join(base, 'vms')
	const home = join(root, 'Home')
	const backups = join(home, 'Backups', 'Machines')
	const pool = join(root, 'pool')
	const catalog = join(root, 'catalog.json')
	await mkdir(join(vms, 'aaaaaaaa'), {recursive: true})
	await mkdir(backups, {recursive: true})
	await mkdir(pool)
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(home, 'reefy.raw'), Buffer.alloc(1024, 7))
	await writeFile(catalog, JSON.stringify({version: 1, images: []}))
	await writeFile(join(vms, 'aaaaaaaa', 'disk.qcow2'), 'disk')
	const row = {id: 'aaaaaaaa', name: 'One', vmid: 101, osId: 'debian', cores: 1, memoryGb: 1, memoryMb: 256, ...(sizeGb ? {diskSizeGb: sizeGb} : {}), state: 'stopped', hostId, portForwards: [], layout: layout(sizeGb), ...(storedOn ? {backupPlace: {customize: true, dest: storedOn}} : {})}
	await writeFile(join(base, 'machines.json'), JSON.stringify({machines: [row]}))
	const meta = JSON.stringify({format: 1, sourceId: row.id, createdAt: 1000, notes: '', live: false, disks: ['disk0'], machine: {...row, backupPlace: undefined}})
	const stores = new Map([[FAR, new Map()], [OTHER, new Map()]])
	const stored = join(system ? join(root, 'system') : backups, BACKUP)
	if (storedOn === 'server' || storedOn === 'system') {
		await mkdir(stored, {recursive: true})
		await writeFile(join(stored, 'machine.json'), meta)
		await writeFile(join(stored, 'disk0.qcow2'), 'disk-bytes')
	} else if (storedOn) stores.get(storedOn).set(BACKUP, new Map([['machine.json', Buffer.from(meta)], ['disk0.qcow2', Buffer.from('disk-bytes')]]))
	const state = {domain: 'shut off', pause: null, fail: false, work: [], freeGb: 40, inspected: 3, fetched: 0}
	const work = async (verb) => {
		state.work.push(verb)
		await state.pause
		if (state.fail) throw new Error('copy failed')
	}
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		catalogTtlMs: 0,
		fetchImpl: async () => {
			throw new Error('offline')
		},
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async (path) => ({real: join(home, path.slice('/Home'.length))})},
		diskPlaces: createDiskPlaces({systemDir: base, pools: async () => [{mounted: true, dir: pool, name: 'tank', kind: 'btrfs'}]}),
		resourceGate: gate,
		...(system ? {systemStore: {
			listGuestBackups: async () => [{id: BACKUP, sourceId: row.id, name: 'One', createdAt: 1000, sizeBytes: 77}],
			fetchGuestBackup: async ({path}) => {
				state.fetched++
				await cp(stored, path, {recursive: true})
			},
		}} : {}),
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') {
				if (state.inspected === null) throw new Error('unreadable')
				return JSON.stringify({format: args.includes('-f') ? args[args.indexOf('-f') + 1] : 'qcow2', 'virtual-size': state.inspected * GB, 'actual-size': GB})
			}
			if (cmd === 'qemu-img' && (args[0] === 'convert' || args[0] === 'create')) {
				await work(args[0])
				await writeFile(args[0] === 'create' ? args[3] : args.at(-1), 'disk')
				return ''
			}
			if (cmd === 'virsh') {
				const verb = args[0] === '-c' ? args[2] : args[0]
				if (verb === 'list') return ` Id   Name   State\n------------------\n -    omarchy-aaaaaaaa   ${state.domain}\n`
				return '10\n'
			}
			return ''
		},
		connector: {
			list: async () => [FAR, OTHER].map((id) => ({id, name: id, online: true, allowed: {vms: true}, on: {vms: true}, info: {os: 'Ubuntu 24.04', osId: 'ubuntu'}})),
			call: async (id, name, args = {}) => {
				const store = stores.get(id)
				const files = store.get(args.backupId)
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: state.freeGb, threads: 4, memoryMb: 8192, videoModels: ['vga']}
				if (name === 'vm-state') return {'omarchy-aaaaaaaa': state.domain}
				if (name === 'vm-inspect') return {state: state.domain, disks: state.inspected === null ? [] : [{file: 'disk.qcow2', virtualGb: state.inspected, usedGb: 1}]}
				if (name === 'vm-backup-list') return [...store].filter(([, kept]) => kept.has('machine.json')).map(([backupId]) => ({id: backupId, name: 'One', vmid: 101, sourceId: row.id, createdAt: 1000, sizeBytes: 999}))
				if (name === 'vm-backup-files') {
					if (!files) throw new Error('That backup doesn’t exist')
					return {files: [...files].map(([file, buf]) => ({name: file, size: buf.length}))}
				}
				if (name === 'vm-backup-read') return files?.get('machine.json')?.toString('utf8') ?? ''
				if (name === 'vm-backup-chunk') {
					const buf = files.get(args.name)
					const slice = buf.subarray(args.offset, args.offset + args.length)
					return {data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length}
				}
				if (name === 'vm-backup-put') {
					const kept = files ?? new Map()
					store.set(args.backupId, kept)
					kept.set(args.name, Buffer.concat([kept.get(args.name) ?? Buffer.alloc(0), Buffer.from(args.data, 'base64')]))
					return 'ok'
				}
				if (name === 'vm-backup-delete') {
					store.delete(args.backupId)
					return 'ok'
				}
				if (['vm-guest-copy', 'vm-disk-add', 'vm-backup-import'].includes(name)) await work(name)
				return 'ok'
			},
		},
	})
	await machines.ready
	return {machines, state, vms, backups, stores, placed: join(pool, '.modc-machines'), call: (name, input) => machines.procedures[name].run(input, OWNER)}
}

const VM_PATHS = [
	['a clone', 'machines.clone', {id: 'aaaaaaaa', name: 'Two'}, {}, 'vm.clone', (env) => ['server', [disk(10 * GB, env.vms)]]],
	['a joined clone', 'machines.clone', {id: 'aaaaaaaa', name: 'Two'}, {hostId: FAR}, 'vm.clone', () => [FAR, [disk(10 * GB, 'vms')]]],
	['a new disk', 'machines.addDisk', {id: 'aaaaaaaa', sizeGb: 5}, {}, 'vm.addDisk', (env) => ['server', [disk(5 * GB, join(env.vms, 'aaaaaaaa'))]]],
	['a new disk on a pool', 'machines.addDisk', {id: 'aaaaaaaa', sizeGb: 5, placeId: 'pool:btrfs:tank'}, {}, 'vm.addDisk', (env) => ['server', [disk(5 * GB, env.placed)]]],
	['a new joined disk', 'machines.addDisk', {id: 'aaaaaaaa', sizeGb: 5}, {hostId: FAR}, 'vm.addDisk', () => [FAR, [disk(5 * GB, 'vms')]]],
	['an import', 'machines.importDiskImage', IMPORT, {}, 'vm.import', (env) => ['server', [disk(3 * GB, env.vms)]]],
	['a restore from a joined computer', 'machines.restoreBackup', {backupId: BACKUP}, {storedOn: FAR}, 'vm.restore', (env) => ['server', [disk(10, env.backups), disk(10, env.vms)]]],
	['a restore onto a joined computer', 'machines.restoreBackup', {backupId: BACKUP}, {hostId: FAR, storedOn: 'server'}, 'vm.restore', () => [FAR, [disk(10, 'vms'), disk(10, 'vms')]]],
]

for (const [label, name, input, setup, operation, want] of VM_PATHS) {
	test(`${label} is refused on a short verdict and starts nothing`, async (t) => {
		const g = await realGate(t, {free: 0})
		const env = await machinesEnv(t, g.gate, setup)
		await refused(env.call(name, input), operation)
		const [machineId, rows] = want(env)
		assert.deepEqual(g.seen.held, [{operation, machineId, claims: rows}])
		await wait(30)
		assert.deepEqual(env.state.work, [])
		assert.equal((await env.call('machines.list')).length, 1)
		assert.equal(existsSync(join(env.backups, BACKUP)), setup.storedOn === 'server')
	})

	test(`${label} holds until its work ends`, async (t) => {
		const g = await realGate(t)
		const env = await machinesEnv(t, g.gate, setup)
		const pause = latch(t)
		env.state.pause = pause.closed
		const pending = env.call(name, input)
		await until(() => env.state.work.length === 1)
		await stillHeld(g)
		pause.open()
		const out = await pending
		await released(g)
		if (out.id) assert.deepEqual({...env.machines.importState(out.id), name: ''}, {done: true, error: null, name: ''})
		if (name === 'machines.restoreBackup') assert.equal((await env.call('machines.list')).length, 2)
	})

	test(`${label} releases its hold when the work fails`, async (t) => {
		const g = await realGate(t)
		const env = await machinesEnv(t, g.gate, setup)
		env.state.fail = true
		await env.call(name, input).catch((error) => assert.match(error.message, /copy failed|couldn’t|failed/))
		await released(g)
		assert.equal(env.state.work.length, 1)
	})
}

test('a clone without a recorded size is measured, then estimated at 1 GiB', async (t) => {
	for (const hostId of ['server', FAR]) {
		const g = await realGate(t, {free: 0})
		const env = await machinesEnv(t, g.gate, {hostId, sizeGb: 0})
		await refused(env.call('machines.clone', {id: 'aaaaaaaa'}), 'vm.clone')
		env.state.inspected = null
		await refused(env.call('machines.clone', {id: 'aaaaaaaa'}), 'vm.clone')
		assert.deepEqual(g.seen.held.map((proposal) => proposal.claims[0].amount), [3 * GB, GB], hostId)
	}
})

test('a System Store backup for a joined computer is fetched only after the hold', async (t) => {
	const g = await realGate(t, {free: 0})
	const env = await machinesEnv(t, g.gate, {hostId: FAR, storedOn: 'system', system: true})
	await refused(env.call('machines.restoreBackup', {backupId: BACKUP}), 'vm.restore')
	assert.deepEqual(g.seen.held[0].claims, [disk(77, 'vms'), disk(77, 'vms')])
	assert.equal(env.state.fetched, 0)
	g.state.free = 100 * GB
	await env.call('machines.restoreBackup', {backupId: BACKUP})
	await until(() => g.jobs()[0]?.state === 'confirmed')
	assert.equal(env.state.fetched, 1)
	assert.deepEqual(env.state.work, ['vm-backup-import'])
})

test('the existing free-space checks still apply with a gate', async (t) => {
	const g = await realGate(t)
	const env = await machinesEnv(t, g.gate, {hostId: FAR})
	env.state.freeGb = 0.5
	await assert.rejects(env.call('machines.addDisk', {id: 'aaaaaaaa', sizeGb: 5}), /Not enough free space/)
	assert.deepEqual(g.seen.held, [])
})

async function waiting(g, call) {
	const first = await g.ahead()
	const pending = call()
	pending.catch(() => {})
	await until(() => g.jobs().some((job) => job.state === 'queued'))
	return {pending, go: () => g.real.finish(first)}
}

test('waiting machine requests hold no lock and check again on their turn', async (t) => {
	const cases = [
		['machines.clone', {id: 'aaaaaaaa', name: 'Two'}, {}, (env) => (env.state.domain = 'running'), /Shut down One/],
		['machines.addDisk', {id: 'aaaaaaaa', sizeGb: 5}, {hostId: FAR}, (env) => (env.state.freeGb = 0.5), /Not enough free space/],
		['machines.restoreBackup', {backupId: BACKUP}, {storedOn: FAR}, (env) => env.stores.get(FAR).clear(), /doesn’t exist/],
		['machines.importDiskImage', IMPORT, {}, (env) => (env.state.inspected = 20), /must fit the image/],
	]
	for (const [name, input, setup, change, message] of cases) {
		const g = await realGate(t)
		const env = await machinesEnv(t, g.gate, setup)
		const turn = await waiting(g, () => env.call(name, input))
		const second = env.call(name, input)
		second.catch(() => {})
		await until(() => g.seen.held.length === 2)
		change(env)
		await turn.go()
		await assert.rejects(turn.pending, message, name)
		await assert.rejects(second, message, name)
		assert.deepEqual(env.state.work, [])
		await until(() => g.jobs().every((job) => job.state === 'confirmed'))
	}
})

const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}
const CLONE = {name: 'web', as: 'web-2'}

function containersEnv(gate, {remote = false, row = WEB} = {}) {
	const state = {rows: [row], pause: null, fail: false, work: []}
	const work = async () => {
		state.work.push('copy')
		await state.pause
		if (state.fail) throw new Error('copy failed')
	}
	const containers = createContainers({
		resourceGate: gate,
		storageDir: async () => '/var/lib/incus/storage-pools/default',
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify(remote ? [] : state.rows)
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'copy') await work()
			return ''
		},
		connector: {
			list: async () => [{id: FAR, name: FAR, online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (_id, verb) => {
				if (verb === 'lxc-list') return JSON.stringify(remote ? state.rows : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-copy') {
					await work()
					return JSON.stringify({name: 'web-2'})
				}
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	return {containers, state, call: (name, input) => containers.procedures[name].run(input, OWNER)}
}

for (const remote of [false, true]) {
	const label = remote ? 'a joined container clone' : 'a container clone'
	test(`${label} is refused on a short verdict`, async (t) => {
		const g = await realGate(t, {free: 0})
		const env = containersEnv(g.gate, {remote})
		await refused(env.call('containers.clone', CLONE), 'container.clone')
		assert.deepEqual(g.seen.held, [{operation: 'container.clone', machineId: remote ? FAR : 'server', claims: [disk(8 * GB, remote ? 'containers' : '/var/lib/incus/storage-pools/default')]}])
		assert.deepEqual(env.state.work, [])
	})

	for (const fail of [false, true]) {
		test(`${label} holds until the copy ${fail ? 'fails' : 'ends'}`, async (t) => {
			const g = await realGate(t)
			const env = containersEnv(g.gate, {remote})
			const pause = latch(t)
			Object.assign(env.state, {pause: pause.closed, fail})
			assert.deepEqual(await env.call('containers.clone', CLONE), {name: 'web-2'})
			await stillHeld(g)
			pause.open()
			await released(g)
		})
	}
}

test('a container clone without a quota is estimated at 1 GiB, and a waiting one checks its name again', async (t) => {
	const g = await realGate(t)
	const env = containersEnv(g.gate, {row: {...WEB, expanded_devices: {root: {type: 'disk', path: '/'}}}})
	const turn = await waiting(g, () => env.call('containers.clone', CLONE))
	assert.equal(g.seen.held[0].claims[0].amount, GB)
	env.state.rows = [WEB, {...WEB, name: 'web-2'}]
	await turn.go()
	await assert.rejects(turn.pending, /already a container/)
	await until(() => g.jobs().every((job) => job.state === 'confirmed'))
	assert.deepEqual(env.state.work, [])
})

const COMPOSE = 'services:\n  web:\n    image: nginx:alpine\n    volumes:\n      - pgdata:/var/lib/data\nvolumes:\n  pgdata: {}\n'

async function appsEnv(t, gate, {store = false, owner = true} = {}) {
	let apps
	const root = await tempRoot(t, () => apps?.close())
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const installed = join(dataDir, 'apps', 'installed')
	const volume = join(root, 'volume')
	await mkdir(join(installed, 'notes'), {recursive: true})
	await mkdir(home)
	await mkdir(volume)
	await writeFile(join(installed, 'notes', 'compose.omarchy.yml'), COMPOSE)
	await writeFile(join(volume, 'data'), 'x'.repeat(100))
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({stores: [], apps: [{id: 'notes', name: 'Notes', version: '1', state: 'stopped', permissions: []}], recent: [], defaultsAdded: !store, storesMoved: true, umbrelStoreRemoved: true, permissionsVersion: 2}))
	const repo = join(root, 'store')
	if (store) {
		await mkdir(join(repo, 'plain'), {recursive: true})
		await writeFile(join(repo, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
		await writeFile(join(repo, 'plain', 'omarchy-app.yml'), 'manifestVersion: 1\nid: plain\nname: Plain\nversion: "1"\ninstallSize: 5000\n')
		await writeFile(join(repo, 'plain', 'docker-compose.yml'), 'services:\n  web:\n    image: nginx:alpine\n')
		const git = (...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd: repo, stdio: 'pipe'})
		git('init', '-q', '-b', 'main')
		git('add', '-A')
		git('commit', '-qm', 'store')
	}
	await mkdir(join(root, 'stage', 'wiki'), {recursive: true})
	await writeFile(join(root, 'stage', 'wiki', 'compose.yml'), 'services:\n  web:\n    image: nginx:alpine\n')
	await writeFile(join(root, 'stage', 'record.json'), JSON.stringify({name: 'Wiki', version: '1', appDir: '/old/wiki'}))
	const archive = join(root, 'remote.tar.gz')
	execFileSync('tar', ['-czf', archive, '-C', join(root, 'stage'), 'wiki', 'record.json'])
	const host = (id, extra = {}) => ({id, name: id, online: true, server: false, container: false, guestOf: '', connectorCurrent: true, ...extra})
	const guest = host(FAR, {guestOf: 'abcd1234'})
	const hosts = {[FAR]: guest, abcd1234: guest, [OTHER]: host(OTHER)}
	const state = {pause: null, fail: false, work: [], du: 4000, duPaths: null, sources: {appDir: '/data/apps/wiki', home: '/home/chris', compose: 'services:\n  web:\n    image: nginx:alpine\n', env: {}, bytes: 6000}, folder: null}
	const work = async (verb) => {
		state.work.push(verb)
		await state.pause
		if (state.fail) throw new Error('move failed')
	}
	apps = createApps({
		dataDir,
		home,
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: store ? [{url: `file://${repo}`}] : [],
		systemApps: null,
		healEveryMs: 0,
		isOwner: () => owner,
		resourceGate: gate,
		run: async (cmd, args = [], opts = {}) => {
			if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString()
			if (cmd === 'docker-compose' && args.includes('ps')) return '[{"State":"running"}]'
			if (cmd === 'du' || (cmd === 'podman' && args[1] === 'du')) {
				state.duPaths = args.filter((arg) => arg.startsWith('/'))
				return state.du ? `${state.du}\ttotal\n` : ''
			}
			if (cmd !== 'podman') return ''
			if (args[0] === 'ps') return '[]'
			if (args[0] === 'volume' && args[1] === 'ls') return JSON.stringify([{Name: 'omarchy-notes_pgdata', Mountpoint: volume}])
			if (args[0] === 'volume' && args[1] === 'export') await writeFile(args[args.indexOf('-o') + 1], 'volume-bytes')
			return ''
		},
		forwardInstall: async (target) => {
			await work(`install ${target}`)
			return true
		},
		callAgent: async (_id, name, args = {}) => {
			if (name === 'app-runtime') return {ok: true, missing: []}
			if (name === 'app-move-sources') {
				if (!state.sources) throw new Error('Unknown action')
				const {bytes, ...rest} = state.sources
				return args.measure && bytes ? state.sources : rest
			}
			if (name === 'app-storage-check') {
				if (args.places) return {places: args.places.map((item) => ({id: item.id, exists: true, directory: true, refused: false, resolved: item.path, freeBytes: 10 * GB}))}
				return {sizes: state.folder === null ? [] : args.sizes.map((item) => ({id: item.id, bytes: state.folder, readable: true}))}
			}
			if (name === 'app-import-begin') return {file: 'app--1700000000000.tar.gz'}
			if (name === 'app-import-finish') await work('import')
			if (name === 'app-export-begin') {
				if (state.failExport) await work('export')
				return {file: 'wiki--1700000000000.tar.gz', size: (await stat(archive)).size}
			}
			if (name === 'app-export-chunk') return readChunk(archive, args.offset, args.length)
			return true
		},
		appHost: async (id) => hosts[id] ?? null,
		remoteApps: async () => [{id: 'wiki', name: 'Wiki', version: '1', computerId: OTHER, state: 'running', remote: true}],
	})
	await apps.ready
	return {apps, state, hosts, home, installed, volume, moves: join(dataDir, 'apps', 'moves'), call: (name, input) => apps.procedures[name].run(input, OWNER)}
}

const INSTALL = {appId: 'plain', target: 'abcd1234'}
const OUT = {appId: 'notes', fromHostId: 'server', toHostId: 'abcd1234'}
const BACK = {appId: 'wiki', fromHostId: OTHER, toHostId: 'server'}
const ACROSS = {appId: 'wiki', fromHostId: OTHER, toHostId: FAR}
const step = (machineId, rows, releases = []) => ({operation: 'app.move', machineId, claims: rows, releases})

test('a remote install is refused on a short verdict for the target computer', async (t) => {
	const g = await realGate(t, {free: 0})
	const env = await appsEnv(t, g.gate, {store: true})
	await refused(env.call('apps.install', INSTALL), 'app.install')
	assert.deepEqual(g.seen.held, [{operation: 'app.install', machineId: FAR, claims: [disk(5000, 'apps')]}])
	assert.deepEqual(env.state.work, [])
	assert.equal((await env.call('apps.installReview', INSTALL)).resource.steps[0].machineId, FAR)
	assert.equal((await env.call('apps.installReview', {appId: 'plain'})).resource.steps[0].machineId, 'server')
	const member = await appsEnv(t, g.gate, {store: true, owner: false})
	assert.equal((await member.call('apps.installReview', INSTALL)).resource.steps[0].machineId, 'server')
})

test('a remote install that cannot run is refused before the hold', async (t) => {
	const g = await realGate(t)
	const env = await appsEnv(t, g.gate, {store: true})
	await assert.rejects(env.call('apps.install', {...INSTALL, target: 'nowhere'}), /isn’t joined/)
	await assert.rejects(env.call('apps.install', {...INSTALL, target: '../x'}), /can’t take this install/)
	env.hosts[OTHER].online = false
	await assert.rejects(env.call('apps.install', {...INSTALL, target: OTHER}), /is offline/)
	Object.assign(env.hosts[OTHER], {online: true, container: true})
	await assert.rejects(env.call('apps.install', {...INSTALL, target: OTHER}), /System containers/)
	assert.deepEqual(g.seen.held, [])
	assert.deepEqual(env.state.work, [])
})

test('a waiting remote install checks its target again', async (t) => {
	const g = await realGate(t)
	const env = await appsEnv(t, g.gate, {store: true})
	const turn = await waiting(g, () => env.call('apps.install', {...INSTALL, target: OTHER}))
	env.hosts[OTHER].online = false
	await turn.go()
	await assert.rejects(turn.pending, /is offline/)
	await until(() => g.jobs().every((job) => job.state === 'confirmed'))
	assert.deepEqual(env.state.work, [])
})

test('app moves claim the copy, the relay, and the written app', async (t) => {
	const g = await realGate(t, {free: 0})
	const env = await appsEnv(t, g.gate)
	await refused(env.call('apps.move', OUT), 'app.move')
	assert.deepEqual(env.state.duPaths, [join(env.installed, 'notes'), env.volume])
	await refused(env.call('apps.move', BACK), 'app.move')
	await refused(env.call('apps.move', ACROSS), 'app.move')
	assert.deepEqual(g.seen.held, [
		{operation: 'app.move', machineId: FAR, steps: [step('server', [disk(4000, env.moves)]), step(FAR, [disk(4000, 'apps')]), step('server', [], [disk(4000, env.installed)])]},
		{operation: 'app.move', machineId: 'server', steps: [step(OTHER, [disk(6000, 'apps')]), step('server', [disk(6000, env.installed)]), step(OTHER, [], [disk(6000, 'apps')])]},
		{operation: 'app.move', machineId: FAR, steps: [step(OTHER, [disk(6000, 'apps')]), step('server', [disk(6000, env.moves)]), step(FAR, [disk(6000, 'apps')]), step(OTHER, [], [disk(6000, 'apps')])]},
	])
	assert.deepEqual(env.state.work, [])
	assert.equal(await readFile(join(env.installed, 'notes', 'compose.omarchy.yml'), 'utf8'), COMPOSE)
})

test('app move sizes fall back when they cannot be measured', async (t) => {
	const g = await realGate(t, {free: 0})
	const env = await appsEnv(t, g.gate)
	env.state.du = 0
	await refused(env.call('apps.move', OUT), 'app.move')
	delete env.state.sources.bytes
	env.state.folder = 700
	await refused(env.call('apps.move', ACROSS), 'app.move')
	env.state.sources = null
	await refused(env.call('apps.move', ACROSS), 'app.move')
	assert.deepEqual(g.seen.held.map((proposal) => proposal.steps[0].claims[0].amount), [COMPOSE.length + 100, 700, GB])
})

test('copied folders are charged where they land', async (t) => {
	const g = await realGate(t, {free: 0})
	const env = await appsEnv(t, g.gate)
	env.state.sources.compose = 'services:\n  web:\n    volumes:\n      - /mnt/media/movies:/videos\n'
	env.state.folder = 900
	const copy = {choice: 'copy'}
	await refused(env.call('apps.move', {...ACROSS, ...copy, destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'}}), 'app.move')
	const here = join(env.home, 'Movies')
	await mkdir(here)
	await refused(env.call('apps.move', {...BACK, ...copy, destinations: {'folder:/mnt/media/movies': here}}), 'app.move')
	assert.deepEqual(g.seen.held[0].steps, [step(OTHER, [disk(6900, 'apps')]), step('server', [disk(6000, env.moves)]), step(FAR, [disk(6900, 'apps'), disk(900, 'apps')]), step(OTHER, [], [disk(6000, 'apps')])])
	assert.deepEqual(g.seen.held[1].steps[1], step('server', [disk(6000, env.installed), disk(900, here), disk(900, env.moves)]))
})

for (const [label, name, input, store] of [['a remote install', 'apps.install', INSTALL, true], ['an app move', 'apps.move', OUT, false]]) {
	for (const fail of [false, true]) {
		test(`${label} holds until the work ${fail ? 'fails' : 'ends'}`, async (t) => {
			const g = await realGate(t)
			const env = await appsEnv(t, g.gate, {store})
			const pause = latch(t)
			Object.assign(env.state, {pause: pause.closed, fail})
			const pending = env.call(name, input)
			pending.catch(() => {})
			await until(() => env.state.work.length === 1)
			await stillHeld(g)
			pause.open()
			if (fail) await assert.rejects(pending, /move failed/)
			else await pending
			await released(g)
		})
	}
}

test('a waiting app move leaves the app free and checks again', async (t) => {
	const g = await realGate(t)
	const env = await appsEnv(t, g.gate)
	const turn = await waiting(g, () => env.call('apps.move', {appId: 'notes', toHostId: OTHER}))
	const second = env.call('apps.move', OUT)
	second.catch(() => {})
	await until(() => g.seen.held.length === 2)
	env.hosts[OTHER].online = false
	await turn.go()
	await assert.rejects(turn.pending, /offline/)
	await second
	await until(() => g.jobs().every((job) => job.state === 'confirmed'))
})

test('each newly gated procedure queues and is replayed on its own job', async (t) => {
	for (const name of ['machines.clone', 'machines.addDisk', 'machines.importDiskImage', 'containers.clone', 'apps.move']) assert.ok(GATED_PROCEDURES.includes(name), name)
	const cases = [
		['machines.clone', {id: 'aaaaaaaa', name: 'Two'}, async (g) => (await machinesEnv(t, g)).machines],
		['machines.addDisk', {id: 'aaaaaaaa', sizeGb: 5}, async (g) => (await machinesEnv(t, g)).machines],
		['machines.importDiskImage', IMPORT, async (g) => (await machinesEnv(t, g)).machines],
		['machines.restoreBackup', {backupId: BACKUP}, async (g) => (await machinesEnv(t, g, {storedOn: FAR})).machines],
		['containers.clone', CLONE, async (g) => containersEnv(g).containers],
		['apps.install', INSTALL, async (g) => (await appsEnv(t, g, {store: true})).apps],
		['apps.move', OUT, async (g) => (await appsEnv(t, g)).apps],
	]
	for (const [name, input, make] of cases) {
		const g = await realGate(t)
		const call = await g.serve({...(await make(g.gate)).procedures})
		const first = await g.ahead()
		const answer = await call(name, input)
		assert.equal(answer?.queued, true, name)
		await g.real.finish(first)
		await until(() => g.ledger.job(answer.jobId).state === 'confirmed')
		assert.equal(g.jobs().length, 2, name)
	}
})

test('the new claim builders refuse an unknown size', () => {
	assert.deepEqual(claims.diskClaims({bytes: 0}), {missing: 'disk'})
	assert.deepEqual(claims.diskClaims({bytes: 5, at: 'vms'}), {claims: [disk(5, 'vms')]})
	assert.deepEqual(claims.appMoveClaims({appBytes: 0}), {missing: 'disk'})
})

test('an app move stages the largest copied folder on the destination', () => {
	const folders = [{bytes: 300, at: '/tank/a'}, {bytes: 800, at: '/tank/b'}]
	const built = claims.appMoveClaims({appBytes: 100, folders, sourceId: FAR, destId: 'server', sourceAt: 'apps', destAt: '/apps', stageAt: '/moves'})
	assert.deepEqual(built.steps[1], step('server', [disk(100, '/apps'), disk(300, '/tank/a'), disk(800, '/tank/b'), disk(800, '/moves')]))
	const away = claims.appMoveClaims({appBytes: 100, folders: folders.map(({bytes}) => ({bytes, at: 'apps'})), sourceId: 'server', destId: FAR, sourceAt: '/apps', destAt: 'apps', stageAt: 'apps'})
	assert.deepEqual(away.steps[1], step(FAR, [disk(1200, 'apps'), disk(800, 'apps')]))
	const local = claims.appMoveClaims({appBytes: 100, folders, sourceId: 'server', destId: 'server', sourceAt: '/apps', destAt: '/apps', stageAt: '/moves'})
	assert.deepEqual(local.steps[1], step('server', [disk(100, '/apps'), disk(300, '/tank/a'), disk(800, '/tank/b')]))
})
