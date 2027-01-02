import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import WebSocket from 'ws'

import {createConnector} from '../omarchyd/connector.mjs'
import * as scratch from '../omarchyd/resource/scratch-files.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {assertSameBytes, channelKey, fakeChannel, sha256} from './scratch-channel-fixture.mjs'

const {copyAcross, openScratchWork, SCRATCH_CHUNK} = scratch
const place = {kind: 'joined', computerId: 'box1', path: '/mnt/scratch'}
const spec = (name, guest = 'vms') => ({store: 'scratch', guest, folder: place.path, name})
const open = (connector, guest = 'vms') => openScratchWork({place, connector, guest})
const pieces = (data, size) => {
	const out = []
	for (let at = 0; at < data.length; at += size) out.push(data.subarray(at, at + size))
	return out
}
const writes = (channel) => channel.calls.filter((call) => call.verb === 'scratch-write').map((call) => Buffer.from(call.args.data, 'base64').length)
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function tempDir(t) {
	const dir = await realpath(await mkdtemp(join(os.tmpdir(), 'scratch-stream-')))
	t.after(() => rm(dir, {recursive: true, force: true}))
	return dir
}

test('copyAcross replaces the destination whole and leaves nothing beside it', async (t) => {
	const dir = await tempDir(t)
	const out = join(dir, 'out')
	await writeFile(join(dir, 'from'), 'new bytes')
	await copyAcross(join(dir, 'from'), join(out, 'disk'))
	assert.equal(await readFile(join(out, 'disk'), 'utf8'), 'new bytes')
	assert.equal((await stat(join(out, 'disk'))).mode & 0o777, 0o600)
	await link(join(out, 'disk'), join(dir, 'earlier'))
	await writeFile(join(out, 'disk.part'), 'someone else')
	await writeFile(join(dir, 'from'), 'newer')
	await copyAcross(join(dir, 'from'), join(out, 'disk'))
	assert.equal(await readFile(join(out, 'disk'), 'utf8'), 'newer')
	assert.equal(await readFile(join(dir, 'earlier'), 'utf8'), 'new bytes')
	assert.deepEqual((await readdir(out)).sort(), ['disk', 'disk.part'])
	assert.equal(await readFile(join(out, 'disk.part'), 'utf8'), 'someone else')
})

test('a failed copyAcross keeps the old destination and removes its temporary file', async (t) => {
	const dir = await tempDir(t)
	await writeFile(join(dir, 'disk'), 'old')
	await mkdir(join(dir, 'folder'))
	await assert.rejects(copyAcross(join(dir, 'folder'), join(dir, 'disk')))
	await assert.rejects(copyAcross(join(dir, 'missing'), join(dir, 'disk')), {code: 'ENOENT'})
	assert.equal(await readFile(join(dir, 'disk'), 'utf8'), 'old')
	await assert.rejects(copyAcross(join(dir, 'disk'), join(dir, 'folder')))
	assert.deepEqual((await readdir(dir)).sort(), ['disk', 'folder'])
})

test('copyAcross writes through a linked destination', async (t) => {
	const dir = await tempDir(t)
	await mkdir(join(dir, 'pool'))
	await writeFile(join(dir, 'pool', 'real'), 'old')
	await symlink(join(dir, 'pool', 'real'), join(dir, 'link'))
	await writeFile(join(dir, 'from'), 'new')
	await copyAcross(join(dir, 'from'), join(dir, 'link'))
	assert.equal((await lstat(join(dir, 'link'))).isSymbolicLink(), true)
	assert.equal(await readFile(join(dir, 'pool', 'real'), 'utf8'), 'new')
	assert.deepEqual(await readdir(join(dir, 'pool')), ['real'])
})

test('putFile and getFile use the streaming channel', async (t) => {
	const dir = await tempDir(t)
	const body = randomBytes(SCRATCH_CHUNK * 3 + 11)
	await writeFile(join(dir, 'local'), body)
	for (const guest of ['vms', 'containers']) {
		const channel = fakeChannel()
		const work = await open(channel, guest)
		await work.putFile('a.img', join(dir, 'local'))
		assertSameBytes(channel.files.get(channel.scratchKey('box1', 'a.img')), body)
		await work.getFile('a.img', join(dir, 'copy'))
		assertSameBytes(await readFile(join(dir, 'copy')), body)
		assert.deepEqual(channel.streams.map((s) => [s.mode, s.id, s.spec]), [['push', 'box1', spec('a.img', guest)], ['pull', 'box1', spec('a.img', guest)]])
		assert.deepEqual(channel.verbs().filter((verb) => verb !== 'scratch-stat'), [])
	}
	await symlink(join(dir, 'copy'), join(dir, 'link'))
	const channel = fakeChannel()
	channel.files.set(channel.scratchKey('box1', 'b'), Buffer.from('linked'))
	await (await open(channel)).getFile('b', join(dir, 'link'))
	assert.equal((await lstat(join(dir, 'link'))).isSymbolicLink(), true)
	assert.equal(await readFile(join(dir, 'copy'), 'utf8'), 'linked')
	assert.deepEqual((await readdir(dir)).sort(), ['copy', 'link', 'local'])
})

test('putFile and getFile fall back to chunks on an older connector', async (t) => {
	const dir = await tempDir(t)
	const body = randomBytes(SCRATCH_CHUNK + 5)
	await writeFile(join(dir, 'local'), body)
	for (const reason of ['That backup isn’t valid', 'This computer doesn’t allow virtual machines', 'This computer doesn’t allow the that']) {
		const channel = fakeChannel()
		let tried = 0
		const refuse = async () => {
			tried++
			throw new RpcError('BAD_GATEWAY', reason)
		}
		const work = await open({call: channel.call, pushBackup: refuse, pullBackup: refuse}, 'containers')
		await work.putFile('a', join(dir, 'local'))
		await work.getFile('a', join(dir, 'copy'))
		assert.ok(tried > 0, reason)
		assert.deepEqual(writes(channel), [SCRATCH_CHUNK, 5])
		assertSameBytes(await readFile(join(dir, 'copy')), body)
	}
	assert.deepEqual((await readdir(dir)).sort(), ['copy', 'local'])
})

test('a transfer that breaks partway fails and keeps the local file', async (t) => {
	const dir = await tempDir(t)
	const body = randomBytes(SCRATCH_CHUNK * 2)
	await writeFile(join(dir, 'local'), body)
	await writeFile(join(dir, 'copy'), 'kept')
	const channel = fakeChannel({fail: (_mode, _id, _spec, at) => {
		if (at > 0) throw new RpcError('BAD_GATEWAY', 'The computer went offline')
	}})
	const work = await open(channel)
	await assert.rejects(work.putFile('a', join(dir, 'local')), /offline/)
	channel.files.set(channel.scratchKey('box1', 'a'), body)
	await assert.rejects(work.getFile('a', join(dir, 'copy')), /offline/)
	assert.equal(await readFile(join(dir, 'copy'), 'utf8'), 'kept')
	assert.deepEqual((await readdir(dir)).sort(), ['copy', 'local'])
	assert.deepEqual(channel.verbs().filter((verb) => verb !== 'scratch-stat'), [])

	const short = fakeChannel()
	short.files.set(short.scratchKey('box1', 'a'), body)
	const cut = {...short, pullBackup: async (_id, _spec, write) => (await write(body.subarray(0, 10)), {size: 10})}
	await assert.rejects((await open(cut)).getFile('a', join(dir, 'copy')), {code: 'BAD_GATEWAY'})
	assert.equal(await readFile(join(dir, 'copy'), 'utf8'), 'kept')
	assert.deepEqual((await readdir(dir)).sort(), ['copy', 'local'])
})

test('empty and missing files behave as before', async (t) => {
	const dir = await tempDir(t)
	await writeFile(join(dir, 'empty'), '')
	const channel = fakeChannel()
	const work = await open(channel)
	await work.putFile('a', join(dir, 'empty'))
	await work.getFile('missing', join(dir, 'copy'))
	assert.equal((await stat(join(dir, 'copy'))).size, 0)
	assert.deepEqual(channel.streams, [])
})

test('flushedSha256 answers only when the connector confirms the flush', async () => {
	const body = Buffer.from('held')
	const channel = fakeChannel()
	channel.files.set(channel.scratchKey('box1', 'a'), body)
	assert.equal(await (await open(channel)).flushedSha256('a'), sha256(body))
	const old = fakeChannel({old: ['box1']})
	old.files.set(old.scratchKey('box1', 'a'), body)
	assert.equal(await (await open(old)).flushedSha256('a'), null)
	assert.equal(old.verbs().includes('scratch-read'), false)
	const unflushed = {...channel, call: async () => ({sha256: sha256(body)})}
	assert.equal(await (await open(unflushed)).flushedSha256('a'), null)
	const broken = {...channel, call: async () => {
		throw new RpcError('BAD_GATEWAY', 'Input/output error')
	}}
	await assert.rejects((await open(broken)).flushedSha256('a'), /Input/)
})

test('sha256 asks the connector and falls back to chunks', async () => {
	const body = randomBytes(SCRATCH_CHUNK + 9)
	const channel = fakeChannel()
	channel.files.set(channel.scratchKey('box1', 'a'), body)
	assert.equal(await (await open(channel)).sha256('a'), sha256(body))
	assert.deepEqual(channel.calls, [{id: 'box1', verb: 'scratch-hash', args: {folder: place.path, guest: 'vms', name: 'a'}}])

	const old = fakeChannel({old: ['box1']})
	old.files.set(old.scratchKey('box1', 'a'), body)
	const work = await open(old)
	assert.equal(await work.sha256('a'), sha256(body))
	assert.equal(await work.sha256('a'), sha256(body))
	assert.equal(old.verbs().filter((verb) => verb === 'scratch-hash').length, 1)

	const vague = {...old, call: (id, verb, args) => (verb === 'scratch-hash' ? {ok: true} : old.call(id, verb, args))}
	assert.equal(await (await open(vague)).sha256('a'), sha256(body))
	const broken = {...old, call: async () => {
		throw new RpcError('BAD_GATEWAY', 'The computer went offline')
	}}
	await assert.rejects((await open(broken)).sha256('a'), /offline/)

	const fake = {stat: async () => body.length, readChunk: async (_name, at, n) => body.subarray(at, at + n)}
	assert.equal(await scratch.scratchSha256(fake, 'a'), sha256(body))
	assert.equal(await scratch.scratchSha256({sha256: async () => 'f'.repeat(64)}, 'a'), 'f'.repeat(64))
	await assert.rejects(scratch.scratchSha256({stat: async () => 10, readChunk: async () => Buffer.alloc(0)}, 'a'), {code: 'BAD_GATEWAY'})
})

test('writeStream uses the channel when the size is known', async () => {
	const body = randomBytes(SCRATCH_CHUNK * 2 + 100)
	for (const size of [1000, SCRATCH_CHUNK * 3]) {
		const channel = fakeChannel()
		const work = await open(channel)
		assert.equal(await work.writeStream('a', Readable.from(pieces(body, size)), {size: body.length}), body.length)
		assertSameBytes(channel.files.get(channel.scratchKey('box1', 'a')), body)
		assert.deepEqual(channel.streams, [{mode: 'push', id: 'box1', spec: spec('a'), size: body.length}])
		assert.deepEqual(channel.calls, [])
	}
})

test('writeStream gathers full chunks when the size is unknown or the channel is missing', async () => {
	const body = randomBytes(SCRATCH_CHUNK * 2 + 100)
	const channel = fakeChannel()
	assert.equal(await (await open(channel)).writeStream('a', Readable.from(pieces(body, 4096))), body.length)
	assert.deepEqual(writes(channel), [SCRATCH_CHUNK, SCRATCH_CHUNK, 100])
	assertSameBytes(channel.files.get(channel.scratchKey('box1', 'a')), body)
	assert.deepEqual(channel.streams, [])

	const old = fakeChannel({old: ['box1']})
	assert.equal(await (await open(old)).writeStream('a', Readable.from([body]), {size: body.length}), body.length)
	assert.equal(old.streams.length, 1)
	assert.deepEqual(writes(old), [SCRATCH_CHUNK, SCRATCH_CHUNK, 100])
	assertSameBytes(old.files.get(old.scratchKey('box1', 'a')), body)

	const bare = fakeChannel()
	await (await open({call: bare.call})).writeStream('a', Readable.from(pieces(body, 777)), {size: body.length})
	assert.deepEqual(writes(bare), [SCRATCH_CHUNK, SCRATCH_CHUNK, 100])

	const seen = []
	await scratch.writeScratchStream({writeChunk: async (_name, at, data) => seen.push([at, data.length])}, 'a', Readable.from(pieces(body, 5000)))
	assert.deepEqual(seen, [[0, SCRATCH_CHUNK], [SCRATCH_CHUNK, SCRATCH_CHUNK], [SCRATCH_CHUNK * 2, 100]])
})

test('writeStream stops reading while a write is pending', async () => {
	const channel = fakeChannel()
	let release
	const held = new Promise((resolve) => (release = resolve))
	let produced = 0
	const source = Readable.from((async function* () {
		for (let n = 0; n < 64; n++) {
			produced++
			yield Buffer.alloc(64 * 1024)
		}
	})())
	const work = await open({call: async (...args) => (await held, channel.call(...args))})
	const done = work.writeStream('a', source)
	done.catch(() => {})
	await tick(50)
	assert.ok(produced <= 8, `read ${produced} pieces ahead`)
	release()
	assert.equal(await done, 64 * 64 * 1024)
})

test('writeStream refuses a body that differs from its stated size and passes on read errors', async () => {
	const body = randomBytes(SCRATCH_CHUNK + 50)
	for (const size of [body.length - 10, body.length + 10, SCRATCH_CHUNK]) {
		const channel = fakeChannel()
		await assert.rejects((await open(channel)).writeStream('a', Readable.from(pieces(body, 30000)), {size}), {code: 'BAD_GATEWAY'})
		assert.equal(channel.files.size, 0)
	}
	for (const options of [{}, {size: body.length}]) {
		const channel = fakeChannel()
		const failure = new Error('network went away')
		const source = Readable.from((async function* () {
			yield body.subarray(0, SCRATCH_CHUNK)
			throw failure
		})())
		await assert.rejects((await open(channel)).writeStream('a', source, options), (error) => error === failure)
		if (options.size) assert.equal(channel.files.size, 0)
	}
})

test('a download size is trusted only when it counts the decoded bytes', () => {
	const size = (headers, status = 200) => scratch.downloadSize({status, headers: new Headers(headers)})
	assert.equal(size({'content-length': '1234'}), 1234)
	assert.equal(size({'content-length': '1234', 'content-encoding': 'identity'}), 1234)
	for (const headers of [{}, {'content-length': '0'}, {'content-length': 'abc'}, {'content-length': '12, 12'}, {'content-length': '1e3'}, {'content-length': '-5'},
		{'content-length': '1234', 'content-encoding': 'gzip'}, {'content-length': '1234', 'content-encoding': 'br'},
		{'content-length': '1234', 'transfer-encoding': 'chunked'}, {'content-length': '1234', 'content-range': 'bytes 0-9/100'}]) {
		assert.equal(size(headers), null, JSON.stringify(headers))
	}
	assert.equal(size({'content-length': '1234'}, 206), null)
})

const from = {id: 'src', spec: {store: 'vm', backupId: 'move-1', name: 'disk0.qcow2'}}
const to = {id: 'dst', spec: spec('disk0.qcow2')}
const fromKey = channelKey(from.id, from.spec)
const toKey = channelKey(to.id, to.spec)

test('relayStream carries bytes between two computers over the channel', async () => {
	const body = randomBytes(SCRATCH_CHUNK * 12 + 3)
	const channel = fakeChannel()
	channel.files.set(fromKey, body)
	const seen = []
	assert.equal(await scratch.relayStream({connector: channel, from, to, size: body.length, onBytes: async (n) => seen.push(n)}), true)
	assertSameBytes(channel.files.get(toKey), body)
	assert.equal(seen.at(-1), body.length)
	assert.deepEqual(channel.calls, [])

	const uneven = {...channel, pullBackup: async (_id, _spec, write) => {
		for (const part of pieces(body, 100003)) await write(part)
		return {size: body.length}
	}}
	channel.files.delete(toKey)
	assert.equal(await scratch.relayStream({connector: uneven, from, to, size: body.length}), true)
	assertSameBytes(channel.files.get(toKey), body)
	assert.deepEqual((await open(channel)).streamEndpoint('x'), {id: 'box1', spec: spec('x')})
})

test('relayStream holds the source back while the destination is slow', async () => {
	const body = Buffer.alloc(SCRATCH_CHUNK * 40, 1)
	let release
	const held = new Promise((resolve) => (release = resolve))
	let pulled = 0
	const channel = fakeChannel({fail: async (mode, _id, _spec, at) => {
		if (mode === 'pull') pulled = at
		if (mode === 'push' && at > 0) await held
	}})
	channel.files.set(fromKey, body)
	const done = scratch.relayStream({connector: channel, from, to, size: body.length})
	await tick(50)
	assert.ok(pulled <= SCRATCH_CHUNK * 16, `pulled ${pulled}`)
	release()
	assert.equal(await done, true)
})

test('relayStream declines when either side lacks the channel', async () => {
	for (const old of ['src', 'dst']) {
		const channel = fakeChannel({old: [old]})
		channel.files.set(fromKey, Buffer.alloc(100))
		assert.equal(await scratch.relayStream({connector: channel, from, to, size: 100}), false)
		assert.equal(channel.files.has(toKey), false)
	}
	const channel = fakeChannel()
	assert.equal(await scratch.relayStream({connector: {pullBackup: channel.pullBackup}, from, to, size: 100}), false)
	assert.equal(await scratch.relayStream({connector: null, from, to, size: 100}), false)
	assert.equal(await scratch.relayStream({connector: channel, from, to, size: 0}), false)
	assert.deepEqual(channel.streams, [])
})

test('relayStream fails cleanly when either side breaks', {timeout: 5000}, async () => {
	const body = Buffer.alloc(SCRATCH_CHUNK * 20, 2)
	for (const side of ['pull', 'push', 'pulled']) {
		const channel = fakeChannel({fail: (mode, _id, _spec, at) => {
			if (mode === side && at >= SCRATCH_CHUNK * 2) throw new RpcError('BAD_GATEWAY', `${side} broke`)
		}})
		channel.files.set(fromKey, body)
		await assert.rejects(scratch.relayStream({connector: channel, from, to, size: body.length}), new RegExp(`${side} broke`))
		assert.equal(channel.files.has(toKey), false)
	}
	const channel = fakeChannel()
	channel.files.set(fromKey, body)
	for (const size of [body.length - 1, body.length + 1]) {
		await assert.rejects(scratch.relayStream({connector: channel, from, to, size}), {code: 'BAD_GATEWAY'})
		assert.equal(channel.files.has(toKey), false)
	}
	channel.files.delete(fromKey)
	await assert.rejects(scratch.relayStream({connector: channel, from, to, size: body.length}), /doesn’t exist/)
})

test('pullStreamToFile lands a channel file locally or declines', async (t) => {
	const dir = await tempDir(t)
	const body = randomBytes(SCRATCH_CHUNK + 1)
	const channel = fakeChannel()
	channel.files.set(fromKey, body)
	const path = join(dir, 'disk')
	assert.equal(await scratch.pullStreamToFile({connector: channel, from, path, size: body.length}), true)
	assertSameBytes(await readFile(path), body)
	assert.equal(await scratch.pullStreamToFile({connector: fakeChannel({old: ['src']}), from, path, size: body.length}), false)
	assert.equal(await scratch.pullStreamToFile({connector: {}, from, path, size: body.length}), false)
	await assert.rejects(scratch.pullStreamToFile({connector: channel, from, path, size: body.length + 1}), {code: 'BAD_GATEWAY'})
	assert.deepEqual(await readdir(dir), ['disk'])
	assertSameBytes(await readFile(path), body)
})

test('joined scratch is refused when manage or the guest ability is switched off', async () => {
	const listed = (on, allowed = {manage: true, vms: true, containers: true}) => ({...fakeChannel(), list: async () => [{id: 'other', on: {}}, {id: 'box1', name: 'Desk', allowed, on}]})
	for (const guest of ['vms', 'containers']) {
		const on = {manage: true, vms: true, containers: true}
		await open(listed(on), guest)
		await assert.rejects(open(listed({...on, manage: false}), guest), {code: 'FORBIDDEN', message: /Desk/})
		await assert.rejects(open(listed({...on, [guest]: false}), guest), {code: 'FORBIDDEN', message: /Desk/})
		await assert.rejects(open(listed(on, {...on, manage: false}), guest), {code: 'FORBIDDEN'})
	}
	await open(listed({vms: true, containers: false}, {vms: true}))
})

test('a server scratch subfolder must belong to this user', async (t) => {
	const dir = await tempDir(t)
	await mkdir(join(dir, 'modc-scratch'), {mode: 0o700})
	const uid = process.geteuid()
	t.mock.method(process, 'geteuid', () => uid + 1)
	await assert.rejects(openScratchWork({place: {kind: 'server', path: dir}, guest: 'vms'}), {code: 'PRECONDITION_FAILED', message: /belongs to/})
	const nas = {kind: 'nas', host: 'nas.local', share: 'scratch', folder: '', username: 'owner'}
	assert.equal((await openScratchWork({place: nas, guest: 'vms', mountNas: async () => dir})).dir, join(dir, 'modc-scratch'))
})

async function until(fn, ms = 2000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		const found = await fn()
		if (found) return found
		await tick(10)
	}
	assert.fail('timed out')
}

async function liveAgent(t, allowed, on = allowed) {
	const dataDir = await mkdtemp(join(os.tmpdir(), 'scratch-agent-'))
	const id = 'aabbccddeeff'
	const key = randomBytes(32).toString('base64url')
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: [{id, name: 'desk', keyHash: createHash('sha256').update(key).digest('hex'), allowed, on: {...on}, enrolledAt: 1, lastSeen: null, info: {hostname: 'desk'}}]}))
	const c = createConnector({dataDir, tlsDir: dataDir})
	const server = http.createServer()
	server.on('upgrade', (req, socket, head) => c.upgradeAgent(req, socket, head).catch(() => socket.destroy()))
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/`, {headers: {authorization: `Bearer ${id}:${key}`}})
	const got = []
	ws.on('message', (data, binary) => got.push(binary ? {binary: Buffer.from(data)} : JSON.parse(String(data))))
	await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)))
	t.after(async () => {
		t.mock.method(console, 'error', () => {})
		ws.terminate()
		c.close()
		await new Promise((resolve) => server.close(resolve))
		await rm(dataDir, {recursive: true, force: true})
	})
	const send = (msg) => ws.send(JSON.stringify(msg))
	const frame = (ch, text) => {
		const buf = Buffer.alloc(4 + text.length)
		buf.writeUInt32BE(ch)
		buf.write(text, 4)
		ws.send(buf)
	}
	return {c, id, ws, got, send, frame, next: (op, ch) => until(() => got.find((m) => m.op === op && (ch === undefined || m.ch === ch)))}
}

const abilities = {manage: true, vms: true, containers: true}

test('the connector opens a scratch channel for each guest kind', {timeout: 8000}, async (t) => {
	const a = await liveAgent(t, {manage: true, containers: true})
	const target = spec('web.tar.gz', 'containers')
	const parts = []
	const pull = a.c.backup.pull(a.id, {...target, extra: 'dropped'}, async (buf) => parts.push(Buffer.from(buf)))
	pull.catch(() => {})
	const read = await a.next('open')
	assert.deepEqual({kind: read.kind, mode: read.mode, store: read.store, guest: read.guest, folder: read.folder, name: read.name, extra: read.extra}, {kind: 'backup', mode: 'read', ...target, extra: undefined})
	a.send({op: 'file', ch: read.ch, size: 5, mtime: 7})
	a.frame(read.ch, 'hello')
	await a.next('ack', read.ch)
	a.send({op: 'closed', ch: read.ch, code: 1000, reason: ''})
	assert.deepEqual(await pull, {size: 5, mtime: 7})
	assert.equal(Buffer.concat(parts).toString(), 'hello')

	const push = a.c.backup.push(a.id, target, 4, async () => Buffer.from('disk'))
	const write = await until(() => a.got.find((m) => m.op === 'open' && m.mode === 'write'))
	assert.equal(write.size, 4)
	a.send({op: 'file', ch: write.ch, ready: true})
	await until(() => a.got.find((m) => m.binary))
	a.send({op: 'ack', ch: write.ch})
	await a.next('commit', write.ch)
	a.send({op: 'closed', ch: write.ch, code: 1000, reason: ''})
	assert.deepEqual(await push, {size: 4})
})

test('the connector refuses unsafe or unpermitted scratch channels and calls', {timeout: 8000}, async (t) => {
	const a = await liveAgent(t, abilities, {...abilities, containers: false})
	for (const bad of [{guest: 'files'}, {guest: undefined}, {name: '../x'}, {name: '.x'}, {folder: '/etc'}, {folder: 'relative'}, {folder: '/mnt/../etc'}]) {
		await assert.rejects(a.c.backup.pull(a.id, {...spec('x'), ...bad}, async () => {}), {code: 'BAD_REQUEST'}, JSON.stringify(bad))
	}
	await assert.rejects(a.c.backup.pull(a.id, spec('x', 'containers'), async () => {}), {code: 'FORBIDDEN'})
	await assert.rejects(a.c.call(a.id, 'scratch-stat', {folder: place.path, guest: 'containers', name: 'x'}), {code: 'FORBIDDEN'})
	await a.c.procedures['swarm.setAbilities'].run({id: a.id, manage: false})
	await assert.rejects(a.c.backup.pull(a.id, spec('x'), async () => {}), {code: 'FORBIDDEN'})
	await assert.rejects(a.c.backup.push(a.id, spec('x'), 1, async () => Buffer.from('x')), {code: 'FORBIDDEN'})
	await assert.rejects(a.c.call(a.id, 'scratch-write', {folder: place.path, guest: 'vms', name: 'x', offset: 0, data: 'eA=='}), {code: 'FORBIDDEN'})
	await tick(30)
	assert.equal(a.got.some((m) => m.op === 'open' || m.op === 'call'), false)
})

test('switching manage or the guest ability off ends an open scratch channel', {timeout: 8000}, async (t) => {
	for (const ability of ['manage', 'containers']) {
		const a = await liveAgent(t, abilities)
		const pull = a.c.backup.pull(a.id, spec('x', 'containers'), async () => {})
		pull.catch(() => {})
		const opened = await a.next('open')
		await a.c.procedures['swarm.setAbilities'].run({id: a.id, vms: false})
		await tick(30)
		assert.equal(a.got.some((m) => m.op === 'close'), false)
		await a.c.procedures['swarm.setAbilities'].run({id: a.id, [ability]: false})
		await assert.rejects(pull, /isn’t switched on/)
		await a.next('close', opened.ch)
	}
})

test('scratch copies cross the real connector channel', {timeout: 20000}, async (t) => {
	const dir = await tempDir(t)
	const folder = join(dir, 'chosen')
	const data = join(dir, 'agent', 'omarchy-connector')
	await mkdir(folder)
	await mkdir(join(data, 'vms', 'backups', 'move-1'), {recursive: true})
	const body = randomBytes(SCRATCH_CHUNK * 21 + 17)
	await writeFile(join(dir, 'local'), body)
	await writeFile(join(data, 'vms', 'backups', 'move-1', 'disk0.qcow2'), body)
	const a = await liveAgent(t, abilities)
	const bridge = spawn('python3', ['-B', fileURLToPath(new URL('./connector-scratch-bridge.py', import.meta.url))], {env: {...process.env, XDG_DATA_HOME: join(dir, 'agent'), XDG_CONFIG_HOME: join(dir, 'agent')}, stdio: ['pipe', 'pipe', 'inherit']})
	t.after(() => bridge.kill())
	const verbs = []
	a.ws.on('message', (msg, binary) => {
		if (binary) return bridge.stdin.write(`${JSON.stringify({binary: Buffer.from(msg).toString('base64')})}\n`)
		const parsed = JSON.parse(String(msg))
		if (parsed.op === 'call') verbs.push(parsed.name)
		bridge.stdin.write(`${JSON.stringify({text: String(msg)})}\n`)
	})
	createInterface({input: bridge.stdout}).on('line', (line) => {
		const row = JSON.parse(line)
		a.ws.send(row.binary ? Buffer.from(row.binary, 'base64') : row.text)
	})
	const connector = {list: () => a.c.procedures['swarm.list'].run(), call: (...args) => a.c.call(...args), pullBackup: a.c.backup.pull, pushBackup: a.c.backup.push}
	const work = await openScratchWork({place: {kind: 'joined', computerId: a.id, path: folder}, connector, guest: 'containers'})
	await work.putFile('one', join(dir, 'local'))
	assert.equal(await work.flushedSha256('one'), sha256(body))
	await work.getFile('one', join(dir, 'copy'))
	assertSameBytes(await readFile(join(dir, 'copy')), body)
	assert.equal(await work.writeStream('two', Readable.from(pieces(body, 50000)), {size: body.length}), body.length)
	const backup = {id: a.id, spec: {store: 'vm', backupId: 'move-1', name: 'disk0.qcow2'}}
	assert.equal(await scratch.relayStream({connector, from: backup, to: work.streamEndpoint('three'), size: body.length}), true)
	assert.equal(await scratch.relayStream({connector, from: work.streamEndpoint('three'), to: {id: a.id, spec: {...backup.spec, name: 'disk1.qcow2'}}, size: body.length}), true)
	assertSameBytes(await readFile(join(data, 'vms', 'backups', 'move-1', 'disk1.qcow2')), body)
	await assert.rejects(work.writeStream('two', Readable.from([body]), {size: body.length - 1}), {code: 'BAD_GATEWAY'})
	assertSameBytes(await readFile(join(folder, 'modc-scratch', 'two')), body)
	assert.deepEqual(verbs, ['scratch-hash', 'scratch-stat'])
	await until(async () => (await readdir(join(folder, 'modc-scratch'))).sort().join() === 'one,three,two')
})

test('writeStream reports a source that fails while the channel is opening', async () => {
	const failure = new Error('terminated')
	const source = new Readable({read() {}})
	const channel = fakeChannel()
	const slow = {...channel, pushBackup: async (...args) => {
		source.destroy(failure)
		await tick()
		return channel.pushBackup(...args)
	}}
	await assert.rejects((await open(slow)).writeStream('a', source, {size: 10}), (error) => error === failure)
	const seen = []
	await (await open(channel)).writeStream('b', Readable.from([Buffer.from('ab'), Buffer.from('c')]), {size: 3, onChunk: (chunk) => seen.push(String(chunk))})
	assert.deepEqual(seen, ['ab', 'c'])
})

test('the connector reads a guest’s disks over the channel and never writes them', {timeout: 15000}, async (t) => {
	const dir = await tempDir(t)
	const guest = join(dir, 'agent', 'omarchy-connector', 'vms', 'abcd1234')
	await mkdir(guest, {recursive: true})
	const head = Buffer.alloc(512)
	head.write('QFI\xfb', 0, 'latin1')
	head.writeUInt32BE(3, 4)
	head.writeUInt32BE(104, 100)
	const body = Buffer.concat([head, randomBytes(SCRATCH_CHUNK + 5)])
	await writeFile(join(guest, 'disk.qcow2'), body)
	const a = await liveAgent(t, {vms: true})
	const target = {store: 'guest', guestId: 'abcd1234', name: 'disk.qcow2'}
	await assert.rejects(a.c.backup.push(a.id, target, 1, async () => Buffer.from('x')), {code: 'BAD_REQUEST'})
	for (const bad of [{guestId: 'backups'}, {guestId: '../abcd1234'}, {name: 'domain.xml'}, {name: '../x.qcow2'}, {name: '.qcow2'}, {name: undefined}]) {
		await assert.rejects(a.c.backup.pull(a.id, {...target, ...bad}, async () => {}), {code: 'BAD_REQUEST'}, JSON.stringify(bad))
	}
	const bridge = spawn('python3', ['-B', fileURLToPath(new URL('./connector-scratch-bridge.py', import.meta.url))], {env: {...process.env, XDG_DATA_HOME: join(dir, 'agent'), XDG_CONFIG_HOME: join(dir, 'agent')}, stdio: ['pipe', 'pipe', 'inherit']})
	t.after(() => bridge.kill())
	a.ws.on('message', (msg, binary) => binary || bridge.stdin.write(`${JSON.stringify({text: String(msg)})}\n`))
	createInterface({input: bridge.stdout}).on('line', (line) => {
		const row = JSON.parse(line)
		a.ws.send(row.binary ? Buffer.from(row.binary, 'base64') : row.text)
	})
	const connector = {pullBackup: a.c.backup.pull}
	assert.equal(await scratch.canPull({connector, from: {id: a.id, spec: target}}), true)
	assert.equal(await scratch.canPull({connector, from: {id: a.id, spec: {...target, name: 'gone.qcow2'}}}), false)
	assert.equal(await scratch.pullStreamToFile({connector, from: {id: a.id, spec: target}, path: join(dir, 'copy'), size: body.length}), true)
	assertSameBytes(await readFile(join(dir, 'copy')), body)
	await assert.rejects(scratch.pullStreamToFile({connector, from: {id: a.id, spec: {...target, name: 'gone.qcow2'}}, path: join(dir, 'none'), size: 10}))
	await a.c.procedures['swarm.setAbilities'].run({id: a.id, vms: false})
	await assert.rejects(a.c.backup.pull(a.id, target, async () => {}), {code: 'FORBIDDEN'})
})
