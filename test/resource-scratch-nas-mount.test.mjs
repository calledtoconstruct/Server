import assert from 'node:assert/strict'
import * as real from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createHelper} from '../helper/helper.mjs'

const user = {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}
const ROOT = '/run/omarchy-server-scratch'
const SHARE = `${ROOT}/share`
const PRIVATE = `${ROOT}/private`
const ARGS = ['nas.local', 'scratch', 'owner']

async function setup(t, {owners = {}, failMount = false, failUmount = false, mounted = false} = {}) {
	const base = await real.mkdtemp(join(os.tmpdir(), 'nas-helper-'))
	t.after(() => real.rm(base, {recursive: true, force: true}))
	const local = (path) => {
		assert.ok(path === ROOT || path.startsWith(`${ROOT}/`), `helper touched ${path}`)
		return join(base, path.slice('/run/'.length))
	}
	const state = {mounted, calls: [], ops: [], creds: []}
	const fs = {
		readFile: async (path) => {
			assert.equal(path, '/proc/mounts')
			return `proc /proc proc rw 0 0\n${state.mounted ? `//nas.local/scratch ${SHARE} cifs rw 0 0\n` : ''}`
		},
		mkdir: async (path, opts) => {
			state.ops.push(['mkdir', path])
			return real.mkdir(local(path), opts)
		},
		chmod: async (path, mode) => {
			state.ops.push(['chmod', path])
			return real.chmod(local(path), mode)
		},
		chown: async (path) => void state.ops.push(['chown', path]),
		lstat: async (path) => {
			const st = await real.lstat(local(path))
			st.uid = owners[path] ?? 0
			return st
		},
		open: async (path, flags, mode) => {
			state.ops.push(['open', path, flags, mode])
			return real.open(local(path), flags, mode)
		},
		unlink: async (path) => real.unlink(local(path)),
	}
	const run = async (cmd, args) => {
		state.calls.push([cmd, ...args])
		if (cmd === 'mount') {
			const cred = /credentials=([^,]+)/.exec(args.at(-1))[1]
			state.creds.push({path: cred, text: await real.readFile(local(cred), 'utf8'), mode: (await real.stat(local(cred))).mode & 0o777})
			if (failMount) throw new Error('mount: mount error(13): Permission denied')
			state.mounted = true
		}
		if (cmd === 'umount') {
			if (failUmount) throw new Error('umount: target is busy.')
			state.mounted = false
		}
		return ''
	}
	const helper = createHelper({user, run, fs})
	return {state, base, local, mount: (args = ARGS, stdin = 'scratch-secret\n') => helper.handle('scratch-nas-mount', args, stdin), umount: (args = []) => helper.handle('scratch-nas-umount', args)}
}

test('NAS scratch mounts at the fixed path with safe options and a private credentials file', async (t) => {
	const h = await setup(t)
	assert.equal(await h.mount(), 'ok')
	const [call] = h.state.calls
	assert.deepEqual(call.slice(0, 6), ['mount', '-t', 'cifs', '//nas.local/scratch', SHARE, '-o'])
	const options = call[6].split(',')
	for (const option of ['nosuid', 'nodev', 'noexec', 'uid=1000', 'gid=1000']) assert.ok(options.includes(option), option)
	assert.equal(call.join(' ').includes('scratch-secret'), false)
	const [cred] = h.state.creds
	assert.ok(cred.path.startsWith(`${PRIVATE}/`))
	assert.equal(cred.text, 'username=owner\npassword=scratch-secret\n')
	assert.equal(cred.mode, 0o600)
	const [, , flags, mode] = h.state.ops.find((op) => op[0] === 'open')
	assert.ok(flags & real.constants.O_EXCL)
	assert.ok(flags & real.constants.O_CREAT)
	assert.equal(mode, 0o600)
	assert.equal((await real.stat(h.local(ROOT))).mode & 0o777, 0o711)
	assert.equal((await real.stat(h.local(PRIVATE))).mode & 0o777, 0o700)
	assert.deepEqual(await real.readdir(h.local(PRIVATE)), [])
	assert.deepEqual(await real.readdir(h.local(SHARE)), [])
	assert.equal(h.state.ops.some((op) => op[0] === 'chown' || op[1].startsWith(`${SHARE}/`)), false)
})

test('a failed NAS scratch mount leaves no credentials', async (t) => {
	const h = await setup(t, {failMount: true})
	await assert.rejects(h.mount(), /Permission denied/)
	assert.equal(h.state.creds.length, 1)
	assert.deepEqual(await real.readdir(h.local(PRIVATE)), [])
})

test('NAS scratch verbs refuse caller paths and extra or missing arguments', async (t) => {
	const h = await setup(t)
	await assert.rejects(h.mount(['nas.local', 'scratch', 'work', '/data/scratch-nas', '/data', 'owner']))
	await assert.rejects(h.mount([...ARGS, '/etc']))
	await assert.rejects(h.mount(['nas.local', 'scratch']))
	await assert.rejects(h.umount(['/data/scratch-nas', '/data']))
	await assert.rejects(h.umount([SHARE]))
	assert.deepEqual(h.state.calls, [])
	assert.deepEqual(h.state.ops, [])
})

test('NAS scratch mount refuses bad host, share, username, and password', async (t) => {
	const h = await setup(t)
	for (const host of ['', '-o', 'nas.local/x', 'nas,exec', 'nas local', 'nas.local:445', 'nas\n.local', 'user@nas']) {
		await assert.rejects(h.mount([host, 'scratch', 'owner']), /NAS/, JSON.stringify(host))
	}
	for (const share of ['', '-o', 'a/b', 'a\\b', 'a\nb', 'a\tb', 'a\x7fb', '..', '.']) {
		await assert.rejects(h.mount(['nas.local', share, 'owner']), /share/, JSON.stringify(share))
	}
	for (const name of ['', '-o', 'a\npassword=b', 'a\rb', 'a\x00b']) {
		await assert.rejects(h.mount(['nas.local', 'scratch', name]), /username/, JSON.stringify(name))
	}
	for (const stdin of ['', '\n', 'a\ndomain=b\n', 'a\rb\n', 'a\r\n', 'a\n\n']) {
		await assert.rejects(h.mount(ARGS, stdin), /password/, JSON.stringify(stdin))
	}
	assert.deepEqual(h.state.calls, [])
	assert.deepEqual(h.state.ops, [])
})

test('NAS scratch mount keeps spaces in the password and accepts an IPv4 host', async (t) => {
	const h = await setup(t)
	await h.mount(['192.168.1.20', 'My Share', 'owner'], ' pass word \n')
	assert.equal(h.state.creds[0].text, 'username=owner\npassword= pass word \n')
})

test('NAS scratch mount refuses an unsafe parent folder', async (t) => {
	const foreign = await setup(t, {owners: {[ROOT]: 1000}})
	await real.mkdir(foreign.local(ROOT), {mode: 0o711})
	await assert.rejects(foreign.mount(), /scratch/i)

	const writable = await setup(t)
	await real.mkdir(writable.local(ROOT))
	await real.chmod(writable.local(ROOT), 0o777)
	await assert.rejects(writable.mount(), /scratch/i)

	const linked = await setup(t)
	await real.mkdir(join(linked.base, 'elsewhere'), {mode: 0o700})
	await real.symlink(join(linked.base, 'elsewhere'), linked.local(ROOT))
	await assert.rejects(linked.mount(), /scratch/i)
	assert.deepEqual(await real.readdir(join(linked.base, 'elsewhere')), [])

	const inner = await setup(t, {owners: {[PRIVATE]: 1000}})
	await assert.rejects(inner.mount(), /scratch/i)

	for (const h of [foreign, writable, linked, inner]) assert.deepEqual(h.state.calls, [])
})

test('NAS scratch mount does not stack a second mount', async (t) => {
	const h = await setup(t, {mounted: true})
	await assert.rejects(h.mount(), /mounted/)
	assert.deepEqual(h.state.calls, [])
})

test('NAS scratch unmount uses the fixed path and succeeds when nothing is mounted', async (t) => {
	const idle = await setup(t)
	assert.equal(await idle.umount(), 'ok')
	assert.deepEqual(idle.state.calls, [])

	const busy = await setup(t, {mounted: true})
	assert.equal(await busy.umount(), 'ok')
	assert.deepEqual(busy.state.calls, [['umount', SHARE]])

	const stuck = await setup(t, {mounted: true, failUmount: true})
	await assert.rejects(stuck.umount(), /busy/)
})
