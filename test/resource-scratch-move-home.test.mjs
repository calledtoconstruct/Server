import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

const SOURCE = 'abc123abc123'
const HOLDER = 'def456def456'
const DISK = 'disk-bytes'.repeat(40_000)

const agent = (id) => ({id, name: id, online: true, allowed: {manage: true, vms: true}, on: {manage: true, vms: true}})

async function moveHome(t, kind) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'scratch-move-home-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const data = join(root, 'data')
	const scratch = join(root, 'scratch')
	await mkdir(join(data, 'machines'), {recursive: true})
	await mkdir(scratch)
	const layout = {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}]}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [{id: 'abcd1234', name: 'Desk', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'stopped', hostId: SOURCE, layout}]}))
	const blobs = {'disk0.qcow2': Buffer.from(DISK), 'machine.json': Buffer.from('{}')}
	const held = new Map()
	const calls = []
	let staged = false
	const slice = (buf, args) => {
		const part = buf.subarray(args.offset, args.offset + args.length)
		return {data: part.toString('base64'), bytes: part.length}
	}
	const machines = createMachines({
		dataDir: data,
		kvmDevice: join(root, 'no-kvm'),
		resourceScratch: () => (kind === 'joined' ? {kind, computerId: HOLDER, path: '/srv/scratch'} : {kind, path: scratch}),
		resourceGate: {
			preview: async () => ({verdict: 'approve', reasons: [], usesScratch: true}),
			hold: async () => 'job-scratch',
			finish: async () => {},
			usesScratch: () => true,
		},
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return '{"format":"qcow2"}'
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await writeFile(args.at(-1), await readFile(args.at(-2)))
				return ''
			}
			if (cmd === 'virsh') return (args[0] === '-c' ? args[2] : args[0]) === 'list' ? ' Id   Name   State\n------------------\n' : '10\n'
			return ''
		},
		connector: {
			list: async () => [agent(SOURCE), agent(HOLDER)],
			call: async (id, verb, args = {}) => {
				calls.push(verb)
				if (verb === 'scratch-write') {
					const chunk = Buffer.from(args.data, 'base64')
					const before = held.get(args.name) ?? Buffer.alloc(0)
					const next = Buffer.alloc(Math.max(before.length, args.offset + chunk.length))
					before.copy(next)
					chunk.copy(next, args.offset)
					held.set(args.name, next)
					return {ok: true}
				}
				if (verb === 'scratch-read') return slice(held.get(args.name), args)
				if (verb === 'scratch-stat') return {size: held.get(args.name)?.length ?? 0}
				if (verb === 'scratch-delete') return {ok: held.delete(args.name)}
				if (verb === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, threads: 4, memoryMb: 8192}
				if (verb === 'vm-state') return {'omarchy-abcd1234': 'shut off'}
				if (verb === 'vm-migrate-probe') return {ok: true}
				if (verb === 'vm-backup-files') return {files: Object.entries(blobs).map(([name, buf]) => ({name, size: buf.length}))}
				if (verb === 'vm-backup-chunk') {
					staged ||= (await readdir(scratch, {recursive: true})).some((name) => name.includes('move-abcd1234'))
					return slice(blobs[args.name], args)
				}
				return 'ok'
			},
		},
	})
	await machines.ready
	await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: 'server', mode: 'offline'})
	return {calls, staged, disk: await readFile(join(data, 'machines', 'vms', 'abcd1234', 'disk.qcow2'))}
}

test('a move onto this server through its own scratch keeps the disk intact', async (t) => {
	const {staged, disk} = await moveHome(t, 'server')
	assert.ok(staged)
	assert.equal(disk.length, DISK.length)
	assert.ok(disk.equals(Buffer.from(DISK)))
})

test('a move onto this server through joined scratch still copies the disk', async (t) => {
	const {calls, disk} = await moveHome(t, 'joined')
	assert.ok(calls.includes('scratch-read'))
	assert.equal(disk.length, DISK.length)
	assert.ok(disk.equals(Buffer.from(DISK)))
})
