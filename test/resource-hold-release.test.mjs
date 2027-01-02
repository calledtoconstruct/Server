import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {withInternal} from '../omarchyd/resource/internal.mjs'

const DEST = 'def456def456'
const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check) {
	const end = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await wait(15)
	}
}

async function tempRoot(t) {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-hold-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	return root
}

function latch() {
	let open
	const closed = new Promise((resolve) => {
		open = resolve
	})
	return {closed, open}
}

function recordingGate(state = {}) {
	const seen = {held: [], finished: []}
	const gate = {
		preview: async () => ({verdict: 'approve', reasons: []}),
		hold: async () => {
			seen.held.push(`job-${seen.held.length + 1}`)
			await state.onHold?.()
			return seen.held.at(-1)
		},
		finish: async (job) => {
			seen.finished.push(job)
		},
		usesScratch: () => Boolean(state.scratch),
	}
	return {gate, seen}
}

async function containersEnv(t, {remote = false, backups = true} = {}) {
	const root = await tempRoot(t)
	const state = {joined: true, place: {kind: 'server', path: join(root, 'scratch')}, pause: null}
	const {gate, seen} = recordingGate(state)
	const kept = new Map()
	const containers = createContainers({
		backupsDir: backups ? join(root, 'backups') : null,
		allowBackups: async () => {},
		resourceScratch: () => state.place,
		resourceGate: gate,
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify(remote ? [] : [WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'export') {
				await state.pause
				await writeFile(args[2], 'export-bytes')
			}
			return ''
		},
		connector: {
			list: async () => (state.joined ? [{id: DEST, name: DEST, online: true, allowed: {containers: true}, on: {containers: true}}] : []),
			releaseAbsentContainers: async (names, hostId) => {
				kept.set(hostId, [...names])
			},
			call: async (_id, verb) => {
				if (verb === 'lxc-list') return JSON.stringify(remote ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') await state.pause
				if (['lxc-backup', 'lxc-allow-backups', 'lxc-backup-put', 'lxc-restore-backup', 'lxc-delete-backup'].includes(verb)) return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	return {state, seen, kept, call: (name, input) => containers.procedures[name].run(input)}
}

async function machinesEnv(t, {hostId = 'server', running = false} = {}) {
	const root = await tempRoot(t)
	const dataDir = join(root, 'data')
	const guest = join(dataDir, 'machines', 'vms', 'abcd1234')
	const home = join(root, 'Home')
	await mkdir(guest, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(guest, 'disk.qcow2'), 'disk-bytes')
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [{
		id: 'abcd1234',
		name: 'Desk',
		osId: 'debian',
		cores: 1,
		memoryGb: 1,
		diskSizeGb: 8,
		state: running ? 'running' : 'stopped',
		hostId,
		portForwards: [],
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(guest, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}]},
	}]}))
	const state = {virtualGb: 8, inspectFails: false, listFails: false, pause: null, resized: []}
	const {gate, seen} = recordingGate(state)
	let domainState = running ? 'running' : 'shut off'
	const machines = createMachines({
		dataDir,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		resourceGate: gate,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': state.virtualGb * 1024 ** 3, 'actual-size': 1024})
			if (cmd === 'qemu-img' && args[0] === 'resize') {
				await state.pause
				state.resized.push(args.at(-1))
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await state.pause
				await writeFile(args.at(-1), 'disk-bytes')
				return ''
			}
			if (cmd === 'virsh') {
				const verb = args[0] === '-c' ? args[2] : args[0]
				if (verb === 'list') {
					if (state.listFails) throw new Error('libvirt is down')
					return ` Id   Name   State\n------------------\n -    omarchy-abcd1234   ${domainState}\n`
				}
				if (verb === 'suspend') domainState = 'paused'
				if (verb === 'destroy') domainState = 'shut off'
				if (verb === 'resume') domainState = 'running'
				return '10\n'
			}
			return ''
		},
		connector: {
			list: async () => [{id: DEST, name: DEST, online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name) => {
				if (name === 'vm-inspect') {
					if (state.inspectFails) throw new Error('inspect failed')
					return {disks: [{file: 'disk.qcow2', virtualGb: state.virtualGb, usedGb: 1}]}
				}
				if (name === 'vm-disk-resize') return 'ok'
				if (name === 'vm-migrate-probe') return {ok: true}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40}
				if (name === 'vm-state') return {}
				if (['vm-backup-put', 'vm-backup-import', 'vm-backup-delete', 'vm-define', 'vm-drop-domain', 'vm-undefine'].includes(name)) return 'ok'
				throw new Error(`unexpected ${name}`)
			},
		},
	})
	await machines.ready
	return {state, seen, call: (name, input) => machines.procedures[name].run(input)}
}

for (const remote of [false, true]) {
	const where = remote ? 'a joined computer' : 'this server'

	test(`a container backup on ${where} keeps its hold until it ends and a busy refusal releases its own`, async (t) => {
		const env = await containersEnv(t, {remote})
		const pause = latch()
		t.after(pause.open)
		env.state.pause = pause.closed
		const input = {name: 'web', hostId: remote ? DEST : 'server'}
		await env.call('containers.backup', input)
		await wait(30)
		assert.deepEqual(env.seen.finished, [])
		await assert.rejects(env.call('containers.backup', input), /busy/)
		assert.deepEqual(env.seen.finished, ['job-2'])
		pause.open()
		await until(() => env.seen.finished.length === 2)
		assert.deepEqual(env.seen.finished, ['job-2', 'job-1'])
	})
}

test('a container backup releases its hold when the host goes away', async (t) => {
	const env = await containersEnv(t, {remote: true})
	env.state.onHold = () => {
		env.state.joined = false
	}
	await assert.rejects(env.call('containers.backup', {name: 'web'}), /No such container/)
	assert.deepEqual(env.seen.finished, ['job-1'])
})

test('a container backup releases its hold when backups are not set up', async (t) => {
	const env = await containersEnv(t, {backups: false})
	await assert.rejects(env.call('containers.backup', {name: 'web'}), /aren’t set up/)
	assert.deepEqual(env.seen.finished, ['job-1'])
})

for (const [label, place, message] of [
	['is gone', {kind: 'none'}, /no scratch place is ready/],
	['cannot be opened', {kind: 'server', path: 'relative'}, /Choose a folder/],
]) {
	test(`a container move cleans up when scratch ${label}`, async (t) => {
		const env = await containersEnv(t)
		const move = {name: 'web', toHostId: DEST, mode: 'offline'}
		env.state.scratch = true
		env.state.onHold = () => {
			env.state.place = place
		}
		await assert.rejects(env.call('containers.move', move), message)
		assert.deepEqual(env.seen.finished, ['job-1'])
		await env.call('containers.list')
		assert.deepEqual(env.kept.get(DEST), [])
		await assert.rejects(env.call('containers.move', withInternal(move, {resourceResume: true, resourceSequence: true, useScratch: true})), message)
		env.state.scratch = false
		assert.deepEqual(await env.call('containers.move', move), {name: 'web', hostId: DEST})
		assert.deepEqual(env.seen.finished, ['job-1', 'job-2'])
	})
}

test('a resize releases its hold when the second inspection fails', async (t) => {
	const env = await machinesEnv(t, {hostId: DEST})
	env.state.onHold = () => {
		env.state.inspectFails = true
	}
	await assert.rejects(env.call('machines.resizeDisk', {id: 'abcd1234', diskId: 'disk0', sizeGb: 12}), /inspect failed/)
	assert.deepEqual(env.seen.finished, ['job-1'])
})

test('a resize releases its hold once, whether it runs or is refused', async (t) => {
	const env = await machinesEnv(t)
	const input = {id: 'abcd1234', diskId: 'disk0', sizeGb: 12}
	env.state.onHold = () => {
		env.state.virtualGb = 20
	}
	await assert.rejects(env.call('machines.resizeDisk', input), /only grow/)
	assert.deepEqual(env.seen.finished, ['job-1'])
	env.state.onHold = null
	env.state.virtualGb = 8
	const pause = latch()
	t.after(pause.open)
	env.state.pause = pause.closed
	const resizing = env.call('machines.resizeDisk', input)
	await until(() => env.seen.held.length === 2)
	await wait(30)
	assert.deepEqual(env.seen.finished, ['job-1'])
	pause.open()
	await resizing
	assert.deepEqual(env.state.resized, ['12G'])
	assert.deepEqual(env.seen.finished, ['job-1', 'job-2'])
})

test('a live move releases its hold when the power state cannot be read', async (t) => {
	const env = await machinesEnv(t, {running: true})
	env.state.onHold = () => {
		env.state.listFails = true
	}
	await env.call('machines.move', {id: 'abcd1234', hostId: DEST, mode: 'live'}).catch(() => {})
	assert.deepEqual(env.seen.held, ['job-1'])
	assert.deepEqual(env.seen.finished, ['job-1'])
})

test('a machine backup keeps its hold until the background work ends', async (t) => {
	const env = await machinesEnv(t)
	const pause = latch()
	t.after(pause.open)
	env.state.pause = pause.closed
	await env.call('machines.backup', {id: 'abcd1234'})
	await wait(30)
	assert.deepEqual(env.seen.finished, [])
	pause.open()
	await until(() => env.seen.finished.length === 1)
	assert.deepEqual(env.seen.finished, ['job-1'])
})
