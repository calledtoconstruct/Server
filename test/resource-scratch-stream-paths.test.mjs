import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {withInternal} from '../omarchyd/resource/internal.mjs'
import {SCRATCH_CHUNK} from '../omarchyd/resource/scratch-files.mjs'
import {assertSameBytes, channelKey, fakeChannel, sha256} from './scratch-channel-fixture.mjs'

const SOURCE = 'abc123abc123'
const DEST = 'def456def456'
const HOLD = 'aaa111aaa111'
const joined = {kind: 'joined', computerId: HOLD, path: '/mnt/scratch'}
const CREATE = {name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function tempDir(t) {
	const dir = await realpath(await mkdtemp(join(os.tmpdir(), 'scratch-paths-')))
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

function gate(onFinish = () => {}) {
	const state = {finished: 0}
	state.gate = {
		preview: async () => ({verdict: 'approve', reasons: [], usesScratch: true}),
		hold: async () => 'job-scratch',
		finish: async () => {
			state.finished++
			onFinish()
		},
		usesScratch: () => true,
	}
	return state
}

const agent = (id, ability) => ({id, name: id, online: true, allowed: {manage: true, [ability]: true}, on: {manage: true, [ability]: true}})
const chunked = (channel) => channel.calls.filter((call) => /^(scratch-read|scratch-write|vm-backup-chunk|vm-backup-put|lxc-backup-chunk|lxc-backup-put)$/.test(call.verb) && !/\.sha256$|machine\.json$/.test(call.args.name ?? call.args.file ?? ''))
const routes = (channel) => channel.streams.map((s) => `${s.mode} ${s.id} ${s.spec.store}`)

function vmConnector(channel, blobs = {}) {
	const key = (id, args) => channelKey(id, {store: 'vm', backupId: args.backupId, name: args.name})
	const landed = new Map()
	return {
		landed,
		list: async () => [SOURCE, DEST, HOLD].map((id) => agent(id, 'vms')),
		pullBackup: channel.pullBackup,
		pushBackup: channel.pushBackup,
		call: async (id, verb, args = {}) => {
			const scratched = await channel.call(id, verb, args)
			if (scratched !== undefined) return scratched
			if (verb === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, threads: 4, memoryMb: 8192}
			if (verb === 'vm-state') return {'omarchy-abcd1234': 'shut off'}
			if (verb === 'vm-migrate-probe') return {ok: true}
			if (verb === 'vm-backup') for (const [name, body] of Object.entries(blobs)) channel.files.set(key(id, {backupId: args.backupId, name}), body)
			if (verb === 'vm-backup-files') {
				const prefix = key(id, {backupId: args.backupId, name: ''})
				return {files: [...channel.files].filter(([k]) => k.startsWith(prefix)).map(([k, body]) => ({name: k.slice(prefix.length), size: body.length}))}
			}
			if (verb === 'vm-backup-chunk') return channel.slice(key(id, args), args.offset, args.length)
			if (verb === 'vm-backup-put') channel.put(key(id, args), args.offset, Buffer.from(args.data, 'base64'))
			if (verb === 'vm-backup-import') landed.set(id, channel.files.get(key(id, {backupId: args.backupId, name: 'disk0.qcow2'})))
			return 'ok'
		},
	}
}

async function createEnv(t, {channel = fakeChannel(), body = randomBytes(SCRATCH_CHUNK * 2 + 321), headers = {'content-length': String(body.length)}, place = joined, mountScratchNas, onFinish} = {}) {
	const root = await tempDir(t)
	const dataDir = join(root, 'data')
	const catalog = join(root, 'catalog.json')
	await mkdir(dataDir)
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: sha256(body), sizeMb: 1, adminGroup: 'sudo'}]}))
	const g = gate(onFinish)
	const connector = vmConnector(channel)
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		fetchImpl: async () => {
			const parts = []
			for (let at = 0; at < body.length; at += 16 * 1024) parts.push(body.subarray(at, at + 16 * 1024))
			return new Response(Readable.toWeb(Readable.from(parts)), {status: 200, headers})
		},
		run: async (cmd, args, opts) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts?.input}).toString()
			if (cmd === 'qemu-img' && args?.[0] === 'convert') await writeFile(String(args.at(-1)), 'converted')
			return ''
		},
		kvmDevice: join(root, 'kvm'),
		catalogTtlMs: 0,
		resourceScratch: () => place,
		resourceScratchSecret: () => 'scratch-secret',
		mountScratchNas,
		connector,
		resourceGate: g.gate,
	})
	await machines.ready
	const create = async (extra = {}) => {
		const {id} = await machines.procedures['machines.create'].run({...CREATE, ...extra})
		await until(() => g.finished)
		const saved = JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((m) => m.id === id)
		assert.equal(row.errorMessage, undefined)
		return id
	}
	return {root, dataDir, channel, connector, body, create}
}

test('cleanup after a create reuses the scratch it opened', async (t) => {
	const mounted = join(await tempDir(t), 'nas')
	await mkdir(mounted)
	let done = false
	let late = 0
	const env = await createEnv(t, {
		place: {kind: 'nas', host: 'nas.local', share: 'scratch', folder: '', username: 'owner'},
		mountScratchNas: async () => {
			if (done) {
				late++
				throw new Error('mount failed')
			}
			return mounted
		},
		onFinish: () => (done = true),
	})
	await env.create()
	await tick(100)
	assert.equal(late, 0)
	assert.deepEqual(await readdir(join(mounted, 'modc-scratch')), [])
})

test('a download of known size streams to joined scratch and back', async (t) => {
	const env = await createEnv(t)
	const id = await env.create()
	assert.deepEqual(routes(env.channel), [`push ${HOLD} scratch`, `pull ${HOLD} scratch`])
	assert.equal(env.channel.streams[0].size, env.body.length)
	assert.deepEqual(chunked(env.channel), [])
	assertSameBytes(await readFile(join(env.dataDir, 'machines', 'vms', id, 'disk.qcow2')), env.body)
})

test('a download without a trustworthy size is written in full chunks', async (t) => {
	for (const headers of [{}, {'content-length': '999', 'content-encoding': 'gzip'}]) {
		const env = await createEnv(t, {headers})
		await env.create()
		const sizes = env.channel.calls.filter((call) => call.verb === 'scratch-write').map((call) => Buffer.from(call.args.data, 'base64').length)
		assert.deepEqual(sizes, [SCRATCH_CHUNK, SCRATCH_CHUNK, 321])
		assert.deepEqual(routes(env.channel), [`pull ${HOLD} scratch`])
	}
})

test('a remote create relays the disk from joined scratch over the channel', async (t) => {
	const env = await createEnv(t)
	await env.create({hostId: DEST})
	assert.deepEqual(routes(env.channel).slice(1).sort(), [`pull ${HOLD} scratch`, `push ${DEST} vm`])
	assert.deepEqual(chunked(env.channel), [])
	assertSameBytes(env.connector.landed.get(DEST), env.body)
	assert.deepEqual([...env.channel.files.keys()].filter((key) => key.startsWith(HOLD)), [])
})

test('a remote create falls back to chunks when one side is older', async (t) => {
	const env = await createEnv(t, {channel: fakeChannel({old: [DEST]})})
	await env.create({hostId: DEST})
	assert.equal(env.channel.verbs().includes('vm-backup-put'), true)
	assertSameBytes(env.connector.landed.get(DEST), env.body)
})

const machine = (id, file, hostId = 'server') => ({
	id, name: id, osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'stopped', hostId,
	layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}]},
})

async function moveEnv(t, {hostId = 'server', channel = fakeChannel(), resourceGate} = {}) {
	const root = await tempDir(t)
	const data = join(root, 'data')
	const disk = (id) => join(data, 'machines', 'vms', id, 'disk.qcow2')
	const body = randomBytes(SCRATCH_CHUNK + 77)
	const other = randomBytes(SCRATCH_CHUNK + 99)
	for (const [id, bytes] of [['abcd1234', body], ['abcd5678', other]]) {
		await mkdir(join(data, 'machines', 'vms', id), {recursive: true})
		await writeFile(disk(id), bytes)
	}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [machine('abcd1234', disk('abcd1234'), hostId), machine('abcd5678', disk('abcd5678'))]}))
	const connector = vmConnector(channel, {'disk0.qcow2': body, 'machine.json': Buffer.from('{"ok":true}')})
	const machines = createMachines({
		dataDir: data,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return '{"format":"qcow2"}'
			if (cmd === 'qemu-img' && args[0] === 'convert') return await writeFile(args.at(-1), await readFile(args.at(-2))), ''
			if (cmd === 'virsh') {
				const verb = args[0] === '-c' ? args[2] : args[0]
				if (verb === 'list') return ` Id   Name   State\n------------------\n${hostId === 'server' ? ' -    omarchy-abcd1234   shut off\n' : ''} -    omarchy-abcd5678   shut off\n`
				return '10\n'
			}
			return ''
		},
		kvmDevice: join(root, 'no-kvm'),
		resourceScratch: () => joined,
		resourceGate,
		connector,
	})
	await machines.ready
	const move = (to) => machines.procedures['machines.move'].run(withInternal({id: 'abcd1234', hostId: to, mode: 'offline'}, {useScratch: true}))
	return {data, disk, body, other, channel, connector, machines, move}
}

test('a move from this server through joined scratch streams both legs', async (t) => {
	const env = await moveEnv(t)
	await env.move(DEST)
	assert.deepEqual(routes(env.channel).slice(0, 3).sort(), [`pull ${HOLD} scratch`, `push ${HOLD} scratch`, `push ${DEST} vm`].sort())
	assert.deepEqual(chunked(env.channel), [])
	assertSameBytes(env.connector.landed.get(DEST), env.body)
})

test('a move between joined computers through joined scratch streams both legs', async (t) => {
	const env = await moveEnv(t, {hostId: SOURCE})
	await env.move(DEST)
	assert.deepEqual([...new Set(routes(env.channel))].sort(), [`pull ${SOURCE} vm`, `push ${HOLD} scratch`, `pull ${HOLD} scratch`, `push ${DEST} vm`].sort())
	assert.deepEqual(chunked(env.channel), [])
	assertSameBytes(env.connector.landed.get(DEST), env.body)
})

test('a move onto this server through joined scratch streams both legs', async (t) => {
	const env = await moveEnv(t, {hostId: SOURCE})
	await env.move('server')
	assert.deepEqual([...new Set(routes(env.channel))].sort(), [`pull ${SOURCE} vm`, `push ${HOLD} scratch`, `pull ${HOLD} scratch`].sort())
	assert.deepEqual(chunked(env.channel), [])
	assertSameBytes(await readFile(env.disk('abcd1234')), env.body)
})

test('a move falls back to chunks for an older connector', async (t) => {
	const env = await moveEnv(t, {hostId: SOURCE, channel: fakeChannel({old: [SOURCE, DEST]})})
	await env.move(DEST)
	assert.equal(env.channel.verbs().includes('vm-backup-chunk'), true)
	assert.equal(env.channel.verbs().includes('vm-backup-put'), true)
	assertSameBytes(env.connector.landed.get(DEST), env.body)
})

test('an exchange verifies its scratch copies with the connector’s hash', async (t) => {
	const resourceGate = {
		preview: async (proposal) => ((proposal.steps ?? []).some((step) => step.machineId === 'scratch') ? {verdict: 'approve', reasons: []} : {verdict: 'reject', reasons: ['scratch']}),
		hold: async () => 'job-exchange',
		finish: async () => {},
	}
	const env = await moveEnv(t, {resourceGate})
	await env.machines.procedures['machines.exchange'].run({firstId: 'abcd1234', secondId: 'abcd5678'})
	assert.equal(env.channel.calls.filter((call) => call.verb === 'scratch-hash' && !call.args.probe).length, 2)
	assert.deepEqual(chunked(env.channel), [])
	assertSameBytes(await readFile(env.disk('abcd1234')), env.other)
})

const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}

async function containerEnv(t, {channel = fakeChannel(), exit = 0, failDelete = false} = {}) {
	const root = await tempDir(t)
	const backups = join(root, 'backups')
	const bin = join(root, 'bin')
	await mkdir(backups)
	await mkdir(bin)
	const body = randomBytes(SCRATCH_CHUNK * 2 + 55)
	await writeFile(join(root, 'export'), body)
	await writeFile(join(bin, 'incus'), `#!/bin/sh\n[ "$1 $2 $3" = "export web -" ] || exit 9\ncat '${join(root, 'export')}'\nexit ${exit}\n`)
	await chmod(join(bin, 'incus'), 0o755)
	const path = process.env.PATH
	process.env.PATH = `${bin}:${path}`
	t.after(() => (process.env.PATH = path))
	const key = (id, name) => channelKey(id, {store: 'lxc', name})
	const landed = {}
	const containers = createContainers({
		backupsDir: backups,
		allowBackups: async () => {},
		resourceScratch: () => joined,
		resourceGate: gate().gate,
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'delete' && failDelete) throw new Error('delete refused')
			return ''
		},
		connector: {
			list: async () => [DEST, HOLD].map((id) => agent(id, 'containers')),
			pullBackup: channel.pullBackup,
			pushBackup: channel.pushBackup,
			call: async (id, verb, args = {}) => {
				const scratched = await channel.call(id, verb, args)
				if (scratched !== undefined) return scratched
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-backup-put') channel.put(key(id, args.file), args.offset, Buffer.from(args.data, 'base64'))
				if (verb === 'lxc-backup-stat') {
					if (!channel.files.has(key(id, args.file))) throw new Error('No such backup')
					return JSON.stringify({size: channel.files.get(key(id, args.file)).length})
				}
				if (verb === 'lxc-backup-chunk') return JSON.stringify(channel.slice(key(id, args.file), args.offset, args.length))
				if (verb === 'lxc-restore-backup') {
					Object.assign(landed, {file: args.file, body: channel.files.get(key(id, args.file)), side: String(channel.files.get(key(id, `${args.file}.sha256`)))})
				}
				return JSON.stringify({ok: true})
			},
		},
	})
	const move = () => containers.procedures['containers.move'].run({name: 'web', toHostId: DEST, mode: 'offline'})
	return {backups, body, channel, landed, containers, move}
}

test('a container export is written in full chunks, hashed on the connector, and relayed over the channel', {timeout: 15000}, async (t) => {
	const env = await containerEnv(t)
	await env.move()
	assert.deepEqual(chunked(env.channel).map((call) => [call.verb, Buffer.from(call.args.data ?? '', 'base64').length]), [['scratch-write', SCRATCH_CHUNK], ['scratch-write', SCRATCH_CHUNK], ['scratch-write', 55]])
	assert.equal(env.channel.verbs().includes('scratch-hash'), true)
	assert.deepEqual(routes(env.channel).slice(0, 2).sort(), [`pull ${HOLD} scratch`, `push ${DEST} lxc`].sort())
	assertSameBytes(env.landed.body, env.body)
	assert.equal(env.landed.side, `${sha256(env.body)}\n`)
})

test('a failed container export stops the move', {timeout: 15000}, async (t) => {
	const env = await containerEnv(t, {exit: 3})
	await assert.rejects(env.move(), /container export failed/)
	assert.equal(env.channel.verbs().includes('scratch-scrub'), false)
})

test('a container export stops when scratch refuses the write', {timeout: 15000}, async (t) => {
	const channel = fakeChannel()
	const call = channel.call
	channel.call = async (id, verb, args) => {
		if (verb === 'scratch-write') throw new Error('scratch is full')
		return call(id, verb, args)
	}
	const env = await containerEnv(t, {channel})
	await assert.rejects(env.move(), /scratch is full/)
})

test('checking a kept container scratch copy uses the connector’s hash', {timeout: 15000}, async (t) => {
	const env = await containerEnv(t, {failDelete: true})
	await assert.rejects(env.move(), /delete refused/)
	await writeFile(join(env.backups, env.landed.file), 'x')
	env.channel.files.set(env.channel.scratchKey(HOLD, `${env.landed.file}.sha256`), Buffer.from(`${'0'.repeat(64)}\n`))
	env.channel.calls.length = 0
	await assert.rejects(env.containers.procedures['containers.restoreBackup'].run({file: env.landed.file, as: 'web2'}), /hash does not match/)
	assert.equal(env.channel.verbs().includes('scratch-hash'), true)
	assert.deepEqual(chunked(env.channel), [])
})
