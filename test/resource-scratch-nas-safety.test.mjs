import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {basename, join} from 'node:path'
import {test} from 'node:test'

import {createScratch} from '../omarchyd/resource/scratch.mjs'
import * as files from '../omarchyd/resource/scratch-files.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'

const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
const FIXED = '/run/omarchy-server-scratch/share'
const place = {kind: 'nas', host: 'nas.local', share: 'scratch', folder: 'work', username: 'owner'}
const input = {...place, password: 'scratch-secret'}
const DU = '\t\t1000 blocks of size 4096. 500 blocks available\n'

async function tempDir(t) {
	const dir = await mkdtemp(join(os.tmpdir(), 'scratch-safety-'))
	t.after(() => rm(dir, {recursive: true, force: true}))
	return dir
}

async function store(t, extra = {}) {
	const dir = await tempDir(t)
	const secretsFile = join(dir, 'secret.json')
	const scratch = createScratch({file: join(dir, 'scratch.json'), secretsFile, ...extra})
	await scratch.load()
	return {scratch, dir, secretsFile}
}

async function service(t, extra = {}) {
	const dataDir = await tempDir(t)
	const unmounts = []
	const state = {fail: false}
	const resource = await createResourceService({
		dataDir,
		home: dataDir,
		unmountNas: async () => {
			unmounts.push(resource.scratch.get())
			if (state.fail) throw new Error('target is busy')
		},
		runSmb: async () => DU,
		...extra,
	})
	const set = (value) => resource.procedures['resource.scratch.set'].run(value)
	const clear = () => resource.procedures['resource.scratch.clear'].run()
	return {resource, dataDir, unmounts, state, set, clear}
}

const authFiles = async (dir) => (await readdir(dir)).filter((name) => name.includes('smb'))

function fakeMount(initial = '') {
	const m = {source: initial, calls: [], seen: [], works: true}
	m.mountedSource = async (path) => {
		m.seen.push(path)
		return m.source
	}
	m.run = async (cmd, args, opts) => {
		m.calls.push({cmd, args, opts})
		if (args[2] === 'scratch-nas-umount') m.source = ''
		if (args[2] === 'scratch-nas-mount' && m.works) m.source = `//${args[3]}/${args[4]}`
		return ''
	}
	return m
}

test('the backend mounts NAS scratch at the fixed path without passing a path', async () => {
	const idle = fakeMount()
	idle.works = false
	await assert.rejects(files.mountNasScratch({place, password: ' p ', dataDir: '/data', run: idle.run, mountedSource: idle.mountedSource}), /can’t mount/)
	assert.deepEqual(idle.calls, [{cmd: 'sudo', args: ['-n', HELPER, 'scratch-nas-mount', 'nas.local', 'scratch', 'owner'], opts: {input: ' p \n'}}])
	assert.deepEqual([...new Set(idle.seen)], [FIXED])
})

test('the backend creates the subfolder after mounting and replaces another share', async (t) => {
	const mountpoint = await tempDir(t)
	const m = fakeMount('//other.local/old')
	const dir = await files.mountNasScratch({place, password: 'p', run: m.run, mountpoint, mountedSource: m.mountedSource})
	assert.equal(dir, join(mountpoint, 'work'))
	assert.ok((await stat(dir)).isDirectory())
	assert.deepEqual(m.calls.map((call) => call.args.slice(2, 3)), [['scratch-nas-umount'], ['scratch-nas-mount']])
	assert.equal(m.calls[0].args.length, 3)
	await files.mountNasScratch({place, password: 'p', run: m.run, mountpoint, mountedSource: m.mountedSource})
	assert.equal(m.calls.length, 2)
})

test('the backend refuses to go on when the share is not mounted afterwards', async (t) => {
	const mountpoint = await tempDir(t)
	const m = fakeMount()
	m.works = false
	await assert.rejects(files.mountNasScratch({place, password: 'p', run: m.run, mountpoint, mountedSource: m.mountedSource}), {code: 'PRECONDITION_FAILED'})
	await assert.rejects(files.mountNasScratch({place, password: 'p', run: async () => void (m.source = '//evil/share'), mountpoint, mountedSource: m.mountedSource}), {code: 'PRECONDITION_FAILED'})
	assert.deepEqual(await readdir(mountpoint), [])
})

test('the backend unmounts only when something is mounted and reports failure', async () => {
	const idle = fakeMount()
	await files.unmountNasScratch({run: idle.run, mountedSource: idle.mountedSource})
	assert.deepEqual(idle.calls, [])
	assert.deepEqual(idle.seen, [FIXED])
	const m = fakeMount('//nas.local/scratch')
	await files.unmountNasScratch({run: m.run, mountedSource: m.mountedSource})
	assert.deepEqual(m.calls.map(({cmd, args}) => [cmd, ...args]), [['sudo', '-n', HELPER, 'scratch-nas-umount']])
	await assert.rejects(files.unmountNasScratch({run: async () => { throw new Error('target is busy') }, mountedSource: async () => '//nas.local/scratch'}), (error) => error.code === 'PRECONDITION_FAILED' && /unmount.*busy/.test(error.message))
})

test('clearing or changing a NAS scratch place unmounts it first', async (t) => {
	const s = await service(t)
	await s.set(input)
	await s.set(input)
	await s.set({...place, password: ''})
	assert.equal(s.unmounts.length, 0)
	await assert.rejects(s.set({...input, host: 'bad host'}), {code: 'BAD_REQUEST'})
	await assert.rejects(s.set({...place, host: 'other.local'}), {code: 'BAD_REQUEST'})
	assert.equal(s.unmounts.length, 0)
	await s.set({...input, share: 'second'})
	assert.deepEqual(s.unmounts, [place])
	await s.set({...input, share: 'second', password: 'new-secret'})
	assert.equal(s.unmounts.length, 2)
	await s.set({kind: 'server', path: s.dataDir})
	assert.equal(s.unmounts.length, 3)
	await s.set({kind: 'server', path: join(s.dataDir, 'more')})
	assert.equal(s.unmounts.length, 3)
	await s.set(input)
	assert.equal(s.unmounts.length, 3)
	assert.deepEqual(await s.clear(), {kind: 'none'})
	assert.deepEqual(s.unmounts[3], place)
})

test('a failed unmount keeps the saved NAS place so the owner can retry', async (t) => {
	const s = await service(t)
	await s.set(input)
	s.state.fail = true
	await assert.rejects(s.clear(), /busy/)
	await assert.rejects(s.set({...input, host: 'other.local', password: 'other-secret'}), /busy/)
	await assert.rejects(s.set({kind: 'server', path: s.dataDir}), /busy/)
	assert.deepEqual(s.resource.scratch.get(), place)
	assert.equal(s.resource.scratch.secret(), 'scratch-secret')
	assert.deepEqual(await s.resource.scratch.load(), place)
	assert.equal(s.resource.scratch.secret(), 'scratch-secret')
	s.state.fail = false
	assert.deepEqual(await s.clear(), {kind: 'none'})
})

test('the saved NAS password is reused only for the same host and username', async (t) => {
	const {scratch, dir, secretsFile} = await store(t)
	await scratch.set(input)
	await scratch.set({...place, share: 'second', password: ''})
	assert.equal(scratch.secret(), 'scratch-secret')
	await assert.rejects(scratch.set({...place, host: 'other.local'}), /password/)
	await assert.rejects(scratch.set({...place, username: 'someone'}), /password/)
	assert.equal(scratch.get().share, 'second')
	await scratch.set({kind: 'server', path: dir})
	assert.equal(scratch.secret(), '')
	assert.equal((await readFile(secretsFile, 'utf8')).includes('scratch-secret'), false)
	await assert.rejects(scratch.set(place), /password/)
})

test('a password left behind by an earlier version is not reused', async (t) => {
	const {scratch, dir, secretsFile} = await store(t)
	await writeFile(join(dir, 'scratch.json'), JSON.stringify({kind: 'server', path: dir}))
	await writeFile(secretsFile, JSON.stringify({password: 'old-secret'}))
	await scratch.load()
	assert.equal(scratch.secret(), '')
	await assert.rejects(scratch.set(place), /password/)
})

test('NAS scratch settings use the backup NAS rules and keep the password as typed', async (t) => {
	const {scratch} = await store(t)
	for (const bad of [{host: 'nas.local; rm'}, {host: 'nas.local:445'}, {host: 'nas.local:1445'}, {port: 1445}, {port: 445}, {share: 'a/b'}, {share: '-o'}, {share: '..'}, {username: 'u"x'}, {username: '-u'}, {folder: '../x'}, {folder: 'a"b'}, {password: 'a\nb'}, {password: 'a\rb'}]) {
		await assert.rejects(scratch.set({...input, ...bad}), {code: 'BAD_REQUEST'}, JSON.stringify(bad))
	}
	assert.deepEqual(scratch.get(), {kind: 'none'})
	const saved = await scratch.set({...input, host: 'smb://nas.local', folder: '', password: '  spaced  '})
	assert.deepEqual(saved, {kind: 'nas', host: 'nas.local', share: 'scratch', username: 'owner'})
	assert.equal(scratch.secret(), '  spaced  ')
	assert.equal((await scratch.set({...input, folder: undefined})).folder, undefined)
	assert.equal((await scratch.set({...input, folder: '/a/b/'})).folder, 'a/b')
})

function smbRecorder({fail = false} = {}) {
	const seen = []
	const run = async (cmd, args) => {
		assert.equal(cmd, 'smbclient')
		const auth = args[args.indexOf('-A') + 1]
		seen.push({auth, text: await readFile(auth, 'utf8'), mode: (await stat(auth)).mode & 0o777})
		if (fail) throw new Error('smbclient failed')
		return DU
	}
	return {seen, run}
}

test('scanning NAS scratch uses a fresh private auth file and removes it', async (t) => {
	const rec = smbRecorder()
	const s = await service(t, {runSmb: rec.run})
	await s.set(input)
	await s.resource.facts.scanAll()
	await s.resource.facts.scanAll()
	assert.equal(s.resource.facts.snapshot().machines.scratch.resources.disk.free, 500 * 4096)
	assert.equal(rec.seen.length, 2)
	assert.notEqual(rec.seen[0].auth, rec.seen[1].auth)
	for (const row of rec.seen) {
		assert.match(basename(row.auth), /^resource-scratch-smb-auth-/)
		assert.equal(row.mode, 0o600)
		assert.equal(row.text, 'username=owner\npassword=scratch-secret\n')
	}
	assert.deepEqual(await authFiles(s.dataDir), [])

	const broken = smbRecorder({fail: true})
	const f = await service(t, {runSmb: broken.run})
	await f.set(input)
	await f.resource.facts.scanAll()
	assert.equal(broken.seen.length, 1)
	assert.deepEqual(await authFiles(f.dataDir), [])
})

test('publishing to NAS scratch leaves no auth file behind', async (t) => {
	const dataDir = await tempDir(t)
	const localPath = join(dataDir, 'guest.qcow2')
	await writeFile(localPath, 'disk')
	const rec = smbRecorder()
	await files.publishScratchFile({place, password: 'p', localPath, dataDir, run: rec.run})
	const broken = smbRecorder({fail: true})
	await assert.rejects(files.publishScratchFile({place, password: 'p', localPath, dataDir, run: broken.run}), /failed/)
	assert.match(basename(rec.seen[0].auth), /^resource-scratch-smb-auth-/)
	assert.deepEqual(await authFiles(dataDir), [])
})

test('starting the service removes leftover auth files', async (t) => {
	const dataDir = await tempDir(t)
	await writeFile(join(dataDir, 'resource-scratch-smb.auth'), 'username=owner\npassword=p\n')
	await writeFile(join(dataDir, 'resource-scratch-smb-auth-abc123'), 'username=owner\npassword=p\n')
	await createResourceService({dataDir, home: dataDir})
	assert.deepEqual(await authFiles(dataDir), [])
})

test('deleting a NAS scratch file goes through the mounted share', async (t) => {
	const dataDir = await tempDir(t)
	const dir = join(dataDir, 'mounted')
	await mkdir(join(dir, 'modc-scratch'), {recursive: true})
	await writeFile(join(dir, 'modc-scratch', 'guest.qcow2'), 'disk')
	await writeFile(join(dir, 'guest.qcow2'), 'owner')
	const opened = []
	await files.deleteScratchFile({
		place,
		password: 'p',
		name: 'guest.qcow2',
		dataDir,
		mountNas: async (args) => {
			opened.push(args.place)
			return dir
		},
		run: async (cmd) => assert.fail(`unexpected ${cmd}`),
	})
	assert.deepEqual(opened, [place])
	assert.deepEqual(await readdir(join(dir, 'modc-scratch')), [])
	assert.equal(await readFile(join(dir, 'guest.qcow2'), 'utf8'), 'owner')
	assert.deepEqual(await authFiles(dataDir), [])
})
