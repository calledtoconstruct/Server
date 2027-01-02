import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'

import {RpcError} from '../omarchyd/rpc.mjs'

export const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const FRAME = 256 * 1024

export function assertSameBytes(actual, expected) {
	if (Array.isArray(expected)) {
		assert.equal(actual.length, expected.length)
		expected.forEach((bytes, i) => assertSameBytes(actual[i], bytes))
		return
	}
	// A failed deepEqual on large buffers builds a diff that can exhaust memory.
	assert.ok(Buffer.isBuffer(actual) && actual.equals(expected), `bytes differ: got ${actual?.length ?? actual}, expected ${expected.length}`)
}

export function channelKey(id, spec) {
	return [id, spec.store, spec.backupId ?? '', spec.name].join(':')
}

export function fakeChannel({old = [], fail = null} = {}) {
	const files = new Map()
	const calls = []
	const streams = []
	const scratchKey = (id, name) => channelKey(id, {store: 'scratch', name})
	const put = (key, offset, data) => {
		const prev = offset === 0 ? Buffer.alloc(0) : files.get(key) ?? Buffer.alloc(0)
		const next = Buffer.alloc(Math.max(prev.length, offset + data.length))
		prev.copy(next)
		data.copy(next, offset)
		files.set(key, next)
	}
	const slice = (key, offset, length) => {
		const part = (files.get(key) ?? Buffer.alloc(0)).subarray(offset, offset + length)
		return {data: part.toString('base64'), bytes: part.length}
	}
	const refuse = (id, spec) => {
		if (old.includes(id)) throw new RpcError('BAD_GATEWAY', spec.store === 'scratch' ? 'That backup isn’t valid' : 'This computer doesn’t allow the that')
	}
	const channel = {
		files,
		calls,
		streams,
		scratchKey,
		put,
		slice,
		verbs: () => calls.map((call) => call.verb),
		async call(id, verb, args = {}) {
			calls.push({id, verb, args})
			const key = scratchKey(id, args.name)
			if (verb === 'scratch-write') return put(key, args.offset, Buffer.from(args.data, 'base64')), {ok: true}
			if (verb === 'scratch-read') return slice(key, args.offset, args.length)
			if (verb === 'scratch-stat') return {size: files.get(key)?.length ?? 0}
			if (verb === 'scratch-hash') {
				if (old.includes(id)) throw new RpcError('BAD_GATEWAY', 'Unknown action')
				if (args.probe) return {flushed: true}
				if (!files.has(key)) throw new RpcError('BAD_GATEWAY', 'That scratch file isn’t there')
				return {sha256: sha256(files.get(key)), flushed: true}
			}
			if (verb === 'scratch-convert') return files.set(scratchKey(id, args.dest), files.get(scratchKey(id, args.src))), {ok: true}
			if (verb === 'scratch-scrub') return {ok: true}
			if (verb === 'scratch-delete') return files.delete(key), {ok: true}
			return undefined
		},
		async pullBackup(id, spec, write) {
			streams.push({mode: 'pull', id, spec})
			refuse(id, spec)
			const data = files.get(channelKey(id, spec))
			if (!data) throw new RpcError('BAD_GATEWAY', 'That backup doesn’t exist')
			for (let at = 0; at < data.length; at += FRAME) {
				await fail?.('pull', id, spec, at)
				await write(data.subarray(at, at + FRAME))
			}
			await fail?.('pulled', id, spec, data.length)
			return {size: data.length, mtime: 1}
		},
		async pushBackup(id, spec, size, read) {
			streams.push({mode: 'push', id, spec, size})
			refuse(id, spec)
			const parts = []
			let sent = 0
			while (sent < size) {
				await fail?.('push', id, spec, sent)
				const want = Math.min(FRAME, size - sent)
				let chunk
				try {
					chunk = await read(want)
				} catch {
					throw new RpcError('BAD_GATEWAY', 'Couldn’t read that backup')
				}
				if (!chunk?.length || chunk.length > want) throw new RpcError('BAD_GATEWAY', 'The backup arrived short')
				parts.push(Buffer.from(chunk))
				sent += chunk.length
			}
			files.set(channelKey(id, spec), Buffer.concat(parts))
			return {size}
		},
	}
	return channel
}
