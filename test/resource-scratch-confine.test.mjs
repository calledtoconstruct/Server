import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createScratch} from '../omarchyd/resource/scratch.mjs'
import {openScratchWork} from '../omarchyd/resource/scratch-files.mjs'

const nas = {kind: 'nas', host: 'nas.local', share: 'scratch', folder: '', username: 'owner'}
const joined = {kind: 'joined', computerId: 'box1', path: '/mnt/scratch'}
const unsafe = ['/mnt/../etc', '/mnt/a/../b', '/mnt/./a', '/home/chris/.ssh', '/home/chris/.local/share/x', '/etc', '/etc/ssh', '//etc', '/boot/x', '/proc/1', '/sys/x', '/dev/shm', '/usr/share', '/bin', '/sbin/x', '/lib/x', '/lib64/x', '/run', '/run/user/1000', '/run/mediax', '/var/lib/x', '/var/log', '/var//log/x', '/root/x', '/mnt/a\0b']

async function tempDir(t) {
	const dir = await realpath(await mkdtemp(join(os.tmpdir(), 'scratch-confine-')))
	t.after(() => rm(dir, {recursive: true, force: true}))
	return dir
}

async function store(t) {
	const dir = await tempDir(t)
	const scratch = createScratch({file: join(dir, 'scratch.json'), secretsFile: join(dir, 'secret.json')})
	await scratch.load()
	return {dir, scratch}
}

test('saving scratch refuses hidden and protected folders on the server and on joined computers', async (t) => {
	const {scratch} = await store(t)
	for (const path of unsafe) {
		await assert.rejects(scratch.set({kind: 'server', path}), {code: 'BAD_REQUEST'}, `server ${path}`)
		await assert.rejects(scratch.set({...joined, path}), {code: 'BAD_REQUEST'}, `joined ${path}`)
	}
	for (const path of ['/private/etc/x', '/private/var/log']) await assert.rejects(scratch.set({...joined, path}), {code: 'BAD_REQUEST'}, path)
	assert.deepEqual(scratch.get(), {kind: 'none'})
})

test('saving scratch keeps the folder the owner chose', async (t) => {
	const {dir, scratch} = await store(t)
	for (const path of ['/run/media/chris/disk', '/mnt/data', '/srv/etc', '/var/scratch', '/etcetera', '/private/var/folders/x', '/private/tmp/x']) {
		assert.deepEqual(await scratch.set({...joined, path}), {...joined, path})
	}
	const folder = join(dir, 'chosen')
	await mkdir(folder)
	assert.deepEqual(await scratch.set({kind: 'server', path: folder}), {kind: 'server', path: folder})
	assert.deepEqual(await readdir(folder), [])
	assert.equal((await scratch.set({kind: 'server', path: '/run/media/chris/modc-test-disk'})).path, '/run/media/chris/modc-test-disk')
})

test('saving server scratch checks where a link leads', async (t) => {
	const {dir, scratch} = await store(t)
	await mkdir(join(dir, '.hidden'))
	await symlink(join(dir, '.hidden'), join(dir, 'to-hidden'))
	await symlink('/etc', join(dir, 'to-etc'))
	await symlink('/etc/modc-missing-scratch', join(dir, 'dangling'))
	await symlink(join(dir, '.hidden', 'later'), join(dir, 'dangling-hidden'))
	for (const path of ['to-hidden', 'to-hidden/new/deeper', 'to-etc', 'dangling', 'dangling/inner', 'dangling-hidden']) {
		await assert.rejects(scratch.set({kind: 'server', path: join(dir, path)}), {code: 'BAD_REQUEST'}, path)
	}
	await mkdir(join(dir, 'plain'))
	await symlink(join(dir, 'plain'), join(dir, 'to-plain'))
	assert.equal((await scratch.set({kind: 'server', path: join(dir, 'to-plain')})).path, join(dir, 'to-plain'))
})

test('server and NAS scratch work happens in a private subfolder', async (t) => {
	const dir = await tempDir(t)
	const server = join(dir, 'server')
	const mounted = join(dir, 'mounted')
	await mkdir(server)
	await mkdir(mounted)
	const local = await openScratchWork({place: {kind: 'server', path: server}, guest: 'vms'})
	assert.deepEqual(local, {kind: 'local', dir: join(server, 'modc-scratch')})
	assert.equal((await stat(local.dir)).mode & 0o777, 0o700)
	assert.deepEqual(await openScratchWork({place: {kind: 'server', path: server}, guest: 'vms'}), local)
	const share = await openScratchWork({place: nas, guest: 'containers', mountNas: async () => mounted})
	assert.deepEqual(share, {kind: 'local', dir: join(mounted, 'modc-scratch')})
	assert.equal((await stat(share.dir)).isDirectory(), true)
})

test('a linked or non-folder subfolder is refused', async (t) => {
	const dir = await tempDir(t)
	const elsewhere = join(dir, 'elsewhere')
	await mkdir(elsewhere)
	const cases = {
		linked: (sub) => symlink(elsewhere, sub),
		dangling: (sub) => symlink(join(dir, 'nowhere'), sub),
		file: (sub) => writeFile(sub, 'x'),
	}
	for (const [name, plant] of Object.entries(cases)) {
		const folder = join(dir, name)
		await mkdir(folder)
		await plant(join(folder, 'modc-scratch'))
		await assert.rejects(openScratchWork({place: {kind: 'server', path: folder}, guest: 'vms'}), {code: 'PRECONDITION_FAILED'}, name)
		await assert.rejects(openScratchWork({place: nas, guest: 'vms', mountNas: async () => folder}), {code: 'PRECONDITION_FAILED'}, name)
	}
	assert.deepEqual(await readdir(elsewhere), [])
	await assert.rejects(stat(join(dir, 'nowhere')), {code: 'ENOENT'})
})

test('a scratch folder saved before the rules is checked again before use', async (t) => {
	const dir = await tempDir(t)
	const hidden = join(dir, '.hidden')
	await assert.rejects(openScratchWork({place: {kind: 'server', path: hidden}, guest: 'vms'}), {code: 'PRECONDITION_FAILED'})
	await assert.rejects(stat(hidden), {code: 'ENOENT'})
	await mkdir(hidden)
	await symlink(hidden, join(dir, 'link'))
	await assert.rejects(openScratchWork({place: {kind: 'server', path: join(dir, 'link')}, guest: 'vms'}), {code: 'PRECONDITION_FAILED'})
	await assert.rejects(openScratchWork({place: {...joined, path: '/root/x'}, guest: 'vms', connector: {call: async () => ({})}}), {code: 'PRECONDITION_FAILED'})
	assert.deepEqual(await readdir(hidden), [])
})

test('every joined scratch call names the guest kind', async (t) => {
	const dir = await tempDir(t)
	const local = join(dir, 'local')
	await writeFile(local, 'disk')
	for (const guest of ['vms', 'containers']) {
		const calls = []
		const connector = {call: async (id, verb, args) => {
			calls.push({id, verb, args})
			return {ok: true, size: 4, data: Buffer.from('disk').toString('base64')}
		}}
		const work = await openScratchWork({place: joined, connector, guest})
		assert.equal(work.guest, guest)
		assert.equal(work.folder, joined.path)
		await work.writeChunk('a', 0, 'disk')
		await work.readChunk('a', 0, 4)
		await work.stat('a')
		await work.putFile('a', local)
		await work.getFile('a', join(dir, 'copy'))
		await work.convert('a', 'b', 1)
		await work.scrub('a')
		await work.remove('a')
		assert.equal(await readFile(join(dir, 'copy'), 'utf8'), 'disk')
		assert.deepEqual([...new Set(calls.map((c) => c.verb))].sort(), ['scratch-convert', 'scratch-delete', 'scratch-read', 'scratch-scrub', 'scratch-stat', 'scratch-write'])
		for (const call of calls) {
			assert.equal(call.args.guest, guest)
			assert.equal(call.args.folder, joined.path)
		}
		await assert.rejects(work.stat('.hidden'), {code: 'BAD_REQUEST'})
		await assert.rejects(work.writeChunk('..', 0, 'x'), {code: 'BAD_REQUEST'})
	}
	for (const guest of [undefined, '', 'files']) {
		await assert.rejects(openScratchWork({place: joined, connector: {call: async () => ({})}, guest}), {code: 'PRECONDITION_FAILED'})
	}
})
