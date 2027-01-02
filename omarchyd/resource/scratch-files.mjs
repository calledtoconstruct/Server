import {execFile, spawn} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {lstat, mkdir, open, readdir, readFile, realpath, rename, rm, statfs} from 'node:fs/promises'
import {basename, dirname, join} from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {promisify} from 'node:util'

import {checkNasPassword, cleanMountNas} from '../nas.mjs'
import {RpcError} from '../rpc.mjs'
import {checkScratchPath, checkServerScratchPath} from './scratch.mjs'

const exec = promisify(execFile)
const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
export const NAS_SCRATCH_MOUNT = '/run/omarchy-server-scratch/share'
const SMB_AUTH_PREFIX = 'resource-scratch-smb-auth-'
export const SCRATCH_CHUNK = 256 * 1024
export const SCRATCH_SUBFOLDER = 'modc-scratch'
const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,179}$/
const GUESTS = new Set(['vms', 'containers'])
const SWITCH_NAMES = {manage: 'Manage', vms: 'Virtual machines', containers: 'System containers'}
const RELAY_BUFFER = 8 * SCRATCH_CHUNK
const HASH_MS = 2 * 60 * 60_000

function scratchName(name) {
	const file = basename(String(name ?? ''))
	if (!SAFE_NAME.test(file)) throw new RpcError('BAD_REQUEST', 'That scratch file name isn’t valid.')
	return file
}

function sudoWithInput(args, input) {
	return new Promise((resolve, reject) => {
		const child = spawn('sudo', args, {stdio: ['pipe', 'pipe', 'pipe']})
		let stderr = ''
		child.stderr.on('data', (chunk) => {
			stderr += chunk
		})
		child.stdin.on('error', () => {})
		child.on('error', reject)
		const timer = setTimeout(() => {
			child.kill('SIGTERM')
			reject(new Error('sudo timed out'))
		}, 30_000)
		child.on('close', (code) => {
			clearTimeout(timer)
			if (code === 0) resolve('')
			else reject(new Error(stderr.trim() || `sudo exited ${code}`))
		})
		child.stdin.end(input)
	})
}

function unescapeMount(value) {
	return String(value ?? '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
}

async function readMountedSource(mountpoint) {
	const text = await readFile('/proc/mounts', 'utf8')
	let source = ''
	for (const line of text.split('\n')) {
		const [dev, point] = line.split(' ')
		if (unescapeMount(point) === mountpoint) source = unescapeMount(dev)
	}
	return source
}

async function callHelper(run, verb, args = [], input) {
	const argv = ['-n', HELPER, verb, ...args]
	if (run) await run('sudo', argv, input === undefined ? undefined : {input})
	else if (input === undefined) await exec('sudo', argv, {timeout: 30_000})
	else await sudoWithInput(argv, input)
}

async function safeScratchDir(mountpoint, folder) {
	const dir = folder ? join(mountpoint, folder) : mountpoint
	const checkLinks = async () => {
		let current = mountpoint
		for (const part of folder ? folder.split('/') : []) {
			current = join(current, part)
			const st = await lstat(current).catch(() => null)
			if (st?.isSymbolicLink()) throw new RpcError('PRECONDITION_FAILED', 'Scratch can’t use a link for the NAS folder.')
		}
	}
	await checkLinks()
	await mkdir(dir, {recursive: true, mode: 0o700})
	await checkLinks()
	const root = await realpath(mountpoint)
	const target = await realpath(dir)
	if (target !== root && !target.startsWith(`${root}/`)) throw new RpcError('PRECONDITION_FAILED', 'Scratch can’t use a link for the NAS folder.')
	return dir
}

export async function mountNasScratch({place, password, run, mountpoint = NAS_SCRATCH_MOUNT, mountedSource = readMountedSource}) {
	const {host, share, folder, username} = cleanMountNas(place)
	const source = `//${host}/${share}`
	const cannot = () => new RpcError('PRECONDITION_FAILED', 'This server can’t mount the NAS scratch place. Run the installer again.')
	let current
	try {
		current = await mountedSource(mountpoint)
		if (current !== source) {
			if (current) await callHelper(run, 'scratch-nas-umount')
			await callHelper(run, 'scratch-nas-mount', [host, share, username], `${checkNasPassword(password ?? '')}\n`)
			current = await mountedSource(mountpoint)
		}
	} catch {
		throw cannot()
	}
	if (current !== source) throw cannot()
	return safeScratchDir(mountpoint, folder)
}

export async function mountedNasSpace({place, mountpoint = NAS_SCRATCH_MOUNT, mountedSource = readMountedSource, timeout = 5000}) {
	let timer
	try {
		const {host, share} = cleanMountNas(place)
		if (await mountedSource(mountpoint) !== `//${host}/${share}`) return null
		const late = new Promise((resolve) => {
			timer = setTimeout(resolve, timeout, null)
		})
		const fs = await Promise.race([statfs(mountpoint), late])
		if (!fs || !(fs.blocks > 0)) return null
		return {capacity: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize}
	} catch {
		return null
	} finally {
		clearTimeout(timer)
	}
}

export async function unmountNasScratch({run, mountpoint = NAS_SCRATCH_MOUNT, mountedSource = readMountedSource} = {}) {
	try {
		if (await mountedSource(mountpoint)) await callHelper(run, 'scratch-nas-umount')
	} catch (error) {
		throw new RpcError('PRECONDITION_FAILED', `This server can’t unmount the NAS scratch place. ${String(error?.stderr || error?.message || error).trim()}`.trim())
	}
}

export async function runScratchSmb({place, password, dataDir, command, run, timeout = 60_000}) {
	const {host, share, username} = cleanMountNas(place)
	const auth = join(dataDir, `${SMB_AUTH_PREFIX}${randomBytes(8).toString('hex')}`)
	const body = `username=${username}\npassword=${checkNasPassword(password ?? '')}\n`
	const fh = await open(auth, 'wx', 0o600)
	try {
		try {
			await fh.writeFile(body)
		} finally {
			await fh.close()
		}
		const args = [`//${host}/${share}`, '-A', auth, '-c', command]
		const out = run ? await run('smbclient', args) : await exec('smbclient', args, {timeout})
		return String(out?.stdout ?? out ?? '')
	} finally {
		await rm(auth, {force: true})
	}
}

export async function removeStaleSmbAuth(dataDir) {
	const names = await readdir(dataDir).catch(() => [])
	for (const name of names) {
		if (name === 'resource-scratch-smb.auth' || name.startsWith(SMB_AUTH_PREFIX)) await rm(join(dataDir, name), {force: true}).catch(() => {})
	}
}

async function scratchSubfolder(folder, {owned = false} = {}) {
	const dir = join(folder, SCRATCH_SUBFOLDER)
	await mkdir(dir, {mode: 0o700}).catch((error) => {
		if (error?.code !== 'EEXIST') throw error
	})
	checkScratchSubfolder(await lstat(dir), owned)
	return dir
}

function checkScratchSubfolder(st, owned) {
	if (st.isSymbolicLink()) throw new RpcError('PRECONDITION_FAILED', `Scratch can’t use a link for its ${SCRATCH_SUBFOLDER} folder.`)
	if (!st.isDirectory()) throw new RpcError('PRECONDITION_FAILED', `${SCRATCH_SUBFOLDER} in the scratch place isn’t a folder.`)
	if (owned && process.geteuid && st.uid !== process.geteuid()) throw new RpcError('PRECONDITION_FAILED', `${SCRATCH_SUBFOLDER} in the scratch place belongs to another user.`)
}

const messageOf = (error) => String(error?.message ?? error)
const unknownAction = (error) => /Unknown action|doesn’t know|doesn't know/i.test(messageOf(error))
const stoppedEarly = () => new RpcError('BAD_GATEWAY', 'The scratch copy stopped early.')
const sizeChanged = () => new RpcError('BAD_GATEWAY', 'The scratch copy wasn’t the size it said.')
const streamable = (size) => Number.isSafeInteger(size) && size > 0
const asBuffer = (chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))

// An older connector takes any store it doesn't know for a VM backup.
function noChannel(error, spec) {
	const message = messageOf(error)
	if (/doesn’t allow the that|doesn’t know|Unknown action|isn’t switched on|aren’t switched on/.test(message)) return true
	if (spec?.store === 'vm' || spec?.store === 'lxc') return false
	return /That backup isn’t valid|This computer doesn’t allow virtual machines/.test(message)
}

async function writeAll(fh, buf, offset) {
	let done = 0
	while (done < buf.length) {
		const {bytesWritten} = await fh.write(buf, done, buf.length - done, offset + done)
		if (!bytesWritten) throw new RpcError('BAD_GATEWAY', 'The scratch copy couldn’t be written.')
		done += bytesWritten
	}
}

const NO_DIR_SYNC = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR'])

export async function syncDir(path) {
	try {
		await syncFile(path)
	} catch (error) {
		if (!NO_DIR_SYNC.has(error?.code)) throw error
	}
}

async function replaceFile(path, fill, mode) {
	const link = await lstat(path).catch(() => null)
	const dest = link?.isSymbolicLink() ? await realpath(path) : path
	const part = join(dirname(dest), `.modc-${randomBytes(8).toString('hex')}.part`)
	const out = await open(part, 'wx', 0o600)
	try {
		let kept
		try {
			kept = await fill(out)
			if (mode !== undefined && kept !== false) {
				await out.chmod(mode)
				await out.sync()
			}
		} finally {
			await out.close()
		}
		if (kept === false) {
			await rm(part, {force: true})
			return false
		}
		await rename(part, dest)
		if (mode !== undefined) await syncDir(dirname(dest))
		return true
	} catch (error) {
		await rm(part, {force: true}).catch(() => {})
		throw error
	}
}

export async function pullStreamToFile({connector, from, path, size, onBytes, mode}) {
	if (typeof connector?.pullBackup !== 'function' || !streamable(size)) return false
	return replaceFile(path, async (out) => {
		let offset = 0
		let failure = null
		try {
			await connector.pullBackup(from.id, from.spec, async (buf) => {
				try {
					if (offset + buf.length > size) throw sizeChanged()
					await writeAll(out, buf, offset)
					offset += buf.length
					if (onBytes) await onBytes(offset)
				} catch (error) {
					failure = error
					throw error
				}
			})
		} catch (error) {
			if (failure) throw failure
			if (!offset && noChannel(error, from.spec)) return false
			throw error
		}
		if (offset !== size) throw stoppedEarly()
		return true
	}, mode)
}

export async function canPull({connector, from}) {
	if (typeof connector?.pullBackup !== 'function') return false
	let readable = false
	try {
		await connector.pullBackup(from.id, from.spec, async () => {
			readable = true
			throw new RpcError('BAD_GATEWAY', 'The relay stopped.')
		})
		return true
	} catch {
		return readable
	}
}

function pulledChunks(connector, from, size) {
	const queue = []
	let wake = () => {}
	let ended = false
	let stopped = false
	let failure = null
	const source = (async () => {
		let pulled = 0
		try {
			await connector.pullBackup(from.id, from.spec, async (buf) => {
				if (stopped) throw new RpcError('BAD_GATEWAY', 'The relay stopped.')
				pulled += buf.length
				if (pulled > size) throw sizeChanged()
				await new Promise((taken) => {
					queue.push({buf: Buffer.from(buf), taken})
					wake()
				})
			})
			if (pulled !== size) throw stoppedEarly()
		} catch (error) {
			failure = error
		} finally {
			ended = true
			wake()
		}
	})()
	async function* chunks() {
		for (;;) {
			const next = queue.shift()
			if (next) {
				next.taken()
				yield next.buf
			} else if (ended) {
				if (failure) throw failure
				return
			} else await new Promise((resolve) => (wake = resolve))
		}
	}
	return {
		chunks: Readable.from(chunks(), {objectMode: false}),
		async stop() {
			stopped = true
			for (const next of queue.splice(0)) next.taken()
			await source
		},
	}
}

export async function pullToScratch({connector, from, work, name, size}) {
	if (typeof connector?.pullBackup !== 'function' || !streamable(size)) return false
	if (work.streamEndpoint && await relayStream({connector, from, to: work.streamEndpoint(name), size})) return true
	const pulled = pulledChunks(connector, from, size)
	try {
		await writeScratchStream(work, name, pulled.chunks)
		return true
	} catch (error) {
		if (noChannel(error, from.spec)) return false
		throw error
	} finally {
		await pulled.stop()
	}
}

async function pushStream({connector, to, size, read}) {
	if (typeof connector?.pushBackup !== 'function' || !streamable(size)) return false
	let asked = false
	let failure = null
	try {
		await connector.pushBackup(to.id, to.spec, size, async (n) => {
			asked = true
			try {
				return await read(n)
			} catch (error) {
				failure = error
				throw error
			}
		})
		return true
	} catch (error) {
		if (failure) throw failure
		if (!asked && noChannel(error, to.spec)) return false
		throw error
	}
}

function byteQueue() {
	const parts = []
	let length = 0
	return {
		get length() {
			return length
		},
		push(chunk) {
			if (!chunk.length) return
			parts.push(asBuffer(chunk))
			length += chunk.length
		},
		take(n) {
			const want = Math.min(n, length)
			if (parts.length && parts[0].length >= want) {
				const head = parts[0]
				if (head.length === want) parts.shift()
				else parts[0] = head.subarray(want)
				length -= want
				return head.subarray(0, want)
			}
			const out = Buffer.allocUnsafe(want)
			let at = 0
			while (at < want) {
				const head = parts[0]
				const used = head.copy(out, at, 0, Math.min(head.length, want - at))
				at += used
				if (used === head.length) parts.shift()
				else parts[0] = head.subarray(used)
			}
			length -= want
			return out
		},
	}
}

const DECLINED = Symbol('declined')

export async function relayStream({connector, from, to, size, onBytes}) {
	if (typeof connector?.pullBackup !== 'function' || typeof connector?.pushBackup !== 'function' || !streamable(size)) return false
	const queue = byteQueue()
	const waiters = []
	const wake = () => {
		for (const waiter of waiters.splice(0)) waiter()
	}
	const changed = () => new Promise((resolve) => waiters.push(resolve))
	let pulled = 0
	let sent = 0
	let ended = false
	let stopped = false
	let failure = null
	let source = null
	const start = () => {
		source = (async () => {
			try {
				await connector.pullBackup(from.id, from.spec, async (buf) => {
					while (!stopped && queue.length >= RELAY_BUFFER) await changed()
					if (stopped) throw new RpcError('BAD_GATEWAY', 'The relay stopped.')
					if (pulled + buf.length > size) {
						failure = sizeChanged()
						throw failure
					}
					pulled += buf.length
					queue.push(buf)
					wake()
				})
				if (pulled !== size) failure ??= stoppedEarly()
			} catch (error) {
				failure ??= !pulled && noChannel(error, from.spec) ? DECLINED : error
			} finally {
				ended = true
				wake()
			}
		})()
	}
	const read = async (n) => {
		if (!source) start()
		const last = sent + n >= size
		while (!ended && (last || queue.length < n)) await changed()
		if (failure) throw failure
		const chunk = queue.take(n)
		sent += chunk.length
		wake()
		if (onBytes) await onBytes(sent)
		return chunk
	}
	try {
		return await pushStream({connector, to, size, read})
	} catch (error) {
		if (error === DECLINED) return false
		throw error
	} finally {
		stopped = true
		wake()
		await source
	}
}

async function chunkedSha256(work, name) {
	const hash = createHash('sha256')
	const size = await work.stat(name)
	let offset = 0
	while (offset < size) {
		const chunk = await work.readChunk(name, offset, Math.min(SCRATCH_CHUNK, size - offset))
		if (!chunk.length) throw stoppedEarly()
		hash.update(chunk)
		offset += chunk.length
	}
	return hash.digest('hex')
}

export async function scratchSha256(work, name) {
	return typeof work.sha256 === 'function' ? work.sha256(name) : chunkedSha256(work, name)
}

function byteReader(readable, onChunk) {
	const source = readable[Symbol.asyncIterator]()
	const queue = byteQueue()
	let ended = false
	let failure = null
	readable.on?.('error', (error) => (failure ??= error))
	return {
		queue,
		async fill(n) {
			if (failure) throw failure
			while (!ended && queue.length < n) {
				const next = await source.next()
				if (next.done) ended = true
				else {
					const chunk = asBuffer(next.value)
					onChunk?.(chunk)
					queue.push(chunk)
				}
			}
		},
		async close() {
			if (ended) return
			ended = true
			try {
				if (typeof readable.destroy === 'function') readable.destroy()
				else await source.return?.()
			} catch {}
		},
	}
}

async function writeChunks(work, name, reader) {
	let offset = 0
	for (;;) {
		await reader.fill(SCRATCH_CHUNK)
		if (!reader.queue.length) return offset
		const chunk = reader.queue.take(SCRATCH_CHUNK)
		await work.writeChunk(name, offset, chunk)
		offset += chunk.length
	}
}

export async function writeScratchStream(work, name, readable, {size, onChunk} = {}) {
	if (typeof work.writeStream === 'function') return work.writeStream(name, readable, {size, onChunk})
	const reader = byteReader(readable, onChunk)
	try {
		return await writeChunks(work, name, reader)
	} finally {
		await reader.close()
	}
}

export function downloadSize(res) {
	const header = (name) => String(res?.headers?.get?.(name) ?? '').trim().toLowerCase()
	if (res?.status !== undefined && res.status !== 200) return null
	const encoding = header('content-encoding')
	if ((encoding && encoding !== 'identity') || header('transfer-encoding') || header('content-range')) return null
	const length = header('content-length')
	const size = /^[0-9]+$/.test(length) ? Number(length) : 0
	return streamable(size) ? size : null
}

const switchedOff = (agent, ability) => agent.allowed?.[ability] === false || agent.on?.[ability] === false

function checkScratchSwitches(agent, guest) {
	for (const ability of ['manage', guest]) {
		if (switchedOff(agent, ability)) {
			throw new RpcError('FORBIDDEN', `${SWITCH_NAMES[ability]} isn’t switched on for ${agent.name || 'that computer'}`)
		}
	}
}

async function requireScratchSwitches(connector, id, guest) {
	if (typeof connector?.list !== 'function') return
	const listed = await Promise.resolve().then(() => connector.list()).catch(() => [])
	const agent = (Array.isArray(listed) ? listed : []).find((row) => row?.id === id)
	if (agent) checkScratchSwitches(agent, guest)
}

export function scratchGuestFor(place, agent, guests = []) {
	checkScratchPath(place.path, {joined: true, code: 'PRECONDITION_FAILED'})
	const wanted = [...guests].filter((guest) => GUESTS.has(guest))
	if (!wanted.length) wanted.push([...GUESTS].find((guest) => !switchedOff(agent, guest)) ?? 'vms')
	for (const guest of wanted) checkScratchSwitches(agent, guest)
	return wanted[0]
}

export async function serverScratchFolder(path) {
	const real = await checkServerScratchPath(path, {code: 'PRECONDITION_FAILED'})
	const st = await lstat(join(real, SCRATCH_SUBFOLDER)).catch((error) => {
		if (error?.code === 'ENOENT') return null
		throw error
	})
	if (st) checkScratchSubfolder(st, true)
	return real
}

function joinedScratch({place, connector, guest}) {
	const folder = place.path
	let channel = true
	let hashes = true
	const call = async (verb, args = {}, timeout = 60_000) => {
		if (!connector?.call) throw new RpcError('PRECONDITION_FAILED', 'That computer can’t receive scratch files.')
		try {
			return await connector.call(place.computerId, verb, {folder, guest, ...args}, timeout)
		} catch (error) {
			if (unknownAction(error)) {
				throw new RpcError('PRECONDITION_FAILED', 'That computer needs a connector update before it can hold scratch files.')
			}
			throw error
		}
	}
	const endpoint = (name) => ({id: place.computerId, spec: {store: 'scratch', guest, folder, name: scratchName(name)}})
	const viaChannel = async (size, method, run) => {
		if (!channel || !streamable(size) || typeof connector?.[method] !== 'function') return false
		channel = await run()
		return channel
	}
	const remoteHash = async (file) => {
		if (!hashes || !connector?.call) return null
		try {
			const row = await connector.call(place.computerId, 'scratch-hash', {folder, guest, name: file}, HASH_MS)
			if (typeof row?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(row.sha256)) return row
		} catch (error) {
			if (!unknownAction(error)) throw error
		}
		hashes = false
		return null
	}
	const push = (file, size, read) => viaChannel(size, 'pushBackup', () => pushStream({connector, to: endpoint(file), size, read}))
	return {
		kind: 'joined',
		folder,
		guest,
		streamEndpoint: endpoint,
		async writeChunk(name, offset, data) {
			const buf = Buffer.from(data)
			let at = 0
			while (at < buf.length) {
				const slice = buf.subarray(at, at + SCRATCH_CHUNK)
				await call('scratch-write', {name: scratchName(name), offset: offset + at, data: slice.toString('base64')})
				at += slice.length
			}
		},
		async readChunk(name, offset, length) {
			const row = await call('scratch-read', {name: scratchName(name), offset, length})
			return Buffer.from(String(row?.data ?? ''), 'base64')
		},
		async stat(name) {
			const row = await call('scratch-stat', {name: scratchName(name)})
			return Number(row?.size) || 0
		},
		async sha256(name) {
			const file = scratchName(name)
			return (await remoteHash(file))?.sha256 ?? chunkedSha256(this, file)
		},
		async canFlush() {
			if (!hashes || !connector?.call) return false
			let row
			try {
				row = await connector.call(place.computerId, 'scratch-hash', {folder, guest, name: 'probe', probe: true}, 60_000)
			} catch (error) {
				if (/scratch file isn[’']t there/.test(messageOf(error))) return true
				if (!unknownAction(error)) throw error
				hashes = false
				return false
			}
			return row?.flushed === true
		},
		async flushedSha256(name) {
			const row = await remoteHash(scratchName(name))
			return row?.flushed === true ? row.sha256 : null
		},
		async writeStream(name, readable, {size, onChunk} = {}) {
			const reader = byteReader(readable, onChunk)
			try {
				const file = scratchName(name)
				let sent = 0
				const streamed = await push(file, size, async (n) => {
					const last = sent + n >= size
					await reader.fill(last ? n + 1 : n)
					if (reader.queue.length < n) throw stoppedEarly()
					if (last && reader.queue.length > n) throw sizeChanged()
					sent += n
					return reader.queue.take(n)
				})
				return streamed ? size : await writeChunks(this, file, reader)
			} finally {
				await reader.close()
			}
		},
		async putFile(name, localPath) {
			const file = scratchName(name)
			const fh = await open(localPath, 'r')
			try {
				const size = (await fh.stat()).size
				let offset = 0
				const read = async (n) => {
					const buf = Buffer.alloc(n)
					const {bytesRead} = await fh.read(buf, 0, n, offset)
					offset += bytesRead
					return buf.subarray(0, bytesRead)
				}
				if (await push(file, size, read)) return
				while (offset < size) {
					const chunk = await read(Math.min(SCRATCH_CHUNK, size - offset))
					if (!chunk.length) break
					await this.writeChunk(file, offset - chunk.length, chunk)
				}
			} finally {
				await fh.close()
			}
		},
		async getFile(name, localPath, {mode} = {}) {
			const file = scratchName(name)
			const size = await this.stat(file)
			if (await viaChannel(size, 'pullBackup', () => pullStreamToFile({connector, from: endpoint(file), path: localPath, size, mode}))) return
			await replaceFile(localPath, async (out) => {
				let offset = 0
				while (offset < size) {
					const chunk = await this.readChunk(file, offset, Math.min(SCRATCH_CHUNK, size - offset))
					if (!chunk.length) throw stoppedEarly()
					await writeAll(out, chunk, offset)
					offset += chunk.length
				}
				if (offset !== size) throw stoppedEarly()
			}, mode)
		},
		async convert(src, dest, diskSizeGb) {
			await call('scratch-convert', {src: scratchName(src), dest: scratchName(dest), diskSizeGb: Number(diskSizeGb) || 0}, 6 * 60 * 60_000 + 5 * 60_000)
		},
		async scrub(name, sharePath) {
			await call('scratch-scrub', {name: scratchName(name), ...(sharePath ? {sharePath} : {})}, 60 * 60_000)
		},
		async remove(name) {
			await call('scratch-delete', {name: scratchName(name)}).catch(() => {})
		},
	}
}

export async function openScratchWork({place, guest, password, dataDir, connector, mountNas, run}) {
	if (!place || place.kind === 'none') return null
	if (place.kind === 'server') {
		if (typeof place.path !== 'string' || !place.path.startsWith('/')) throw new RpcError('PRECONDITION_FAILED', 'Choose a folder on this server for scratch.')
		await checkServerScratchPath(place.path, {code: 'PRECONDITION_FAILED'})
		await mkdir(place.path, {recursive: true, mode: 0o700})
		await checkServerScratchPath(place.path, {code: 'PRECONDITION_FAILED'})
		return {kind: 'local', dir: await scratchSubfolder(place.path, {owned: true})}
	}
	if (place.kind === 'nas') {
		const dir = await (mountNas ?? mountNasScratch)({place, password, dataDir, run})
		if (!dir) throw new RpcError('PRECONDITION_FAILED', 'This server can’t mount the NAS scratch place.')
		return {kind: 'local', dir: await scratchSubfolder(dir)}
	}
	if (place.kind === 'joined') {
		if (!place.computerId || typeof place.path !== 'string' || !place.path.startsWith('/')) {
			throw new RpcError('PRECONDITION_FAILED', 'Choose a joined computer and a folder on it for scratch.')
		}
		checkScratchPath(place.path, {joined: true, code: 'PRECONDITION_FAILED'})
		if (!GUESTS.has(guest)) throw new RpcError('PRECONDITION_FAILED', 'Say whether scratch is for virtual machines or system containers.')
		await requireScratchSwitches(connector, place.computerId, guest)
		return joinedScratch({place, connector, guest})
	}
	return null
}

export const scratchAttempt = (label) => `${label}-${randomBytes(6).toString('hex')}`

export function ownScratch(work, attempt) {
	const written = new Set()
	const named = (name) => `${attempt}-${scratchName(name)}`
	const writing = (name) => {
		const file = named(name)
		written.add(file)
		return file
	}
	return {
		kind: work.kind,
		folder: work.folder,
		guest: work.guest,
		attempt,
		streamEndpoint: (name) => work.streamEndpoint(writing(name)),
		writeChunk: (name, ...rest) => work.writeChunk(writing(name), ...rest),
		writeStream: (name, ...rest) => work.writeStream(writing(name), ...rest),
		putFile: (name, ...rest) => work.putFile(writing(name), ...rest),
		convert: (src, dest, size) => work.convert(named(src), writing(dest), size),
		readChunk: (name, ...rest) => work.readChunk(named(name), ...rest),
		stat: (name) => work.stat(named(name)),
		sha256: (name) => scratchSha256(work, named(name)),
		remove: async (name) => {
			if (written.has(named(name))) await work.remove(named(name))
		},
		clear: async () => {
			for (const file of written) await work.remove(file)
			written.clear()
		},
	}
}

export async function scratchLocation(work, names, connector) {
	if (work.kind !== 'joined') return join(work.dir, names.length === 1 ? names[0] : '')
	const id = work.streamEndpoint?.(names[0])?.id
	const listed = await Promise.resolve().then(() => connector?.list?.()).catch(() => null)
	const host = (Array.isArray(listed) ? listed : []).find((row) => row?.id === id)?.name || id || 'the scratch computer'
	return `${join(work.folder, SCRATCH_SUBFOLDER)} on ${host} (${work.attempt ? `${work.attempt}-*` : names.join(', ')})`
}

export function keptFailure(error, note) {
	return new RpcError(error instanceof RpcError ? error.code : 'BAD_GATEWAY', `${note} ${String(error?.message ?? error)}`)
}

export async function unresolveJob(gate, jobId, note, outer) {
	try {
		if (outer) await outer(note)
		else if (jobId) await gate?.unresolve?.(jobId, note)
	} catch (error) {
		console.error('[omarchyd] resource job', error?.message ?? error)
	}
}

export async function deleteScratchFile({place, password, name, dataDir, dropJoined, mountNas, run}) {
	if (!place || place.kind === 'none' || place.kind === 'server' || !name) return
	if (place.kind === 'nas') {
		const file = scratchName(name)
		const work = await openScratchWork({place, password, dataDir, mountNas, run})
		await rm(join(work.dir, file), {force: true})
		return
	}
	if (place.kind === 'joined' && dropJoined) await dropJoined(place.computerId, join(place.path, name))
}

export async function copyAcross(from, to, {mode} = {}) {
	await mkdir(join(to, '..'), {recursive: true, mode: 0o700}).catch(() => {})
	if (mode === undefined) {
		await replaceFile(to, (out) => pipeline(createReadStream(from), out.createWriteStream()))
		return
	}
	await replaceFile(to, async (out) => {
		let offset = 0
		for await (const chunk of createReadStream(from)) {
			await writeAll(out, chunk, offset)
			offset += chunk.length
		}
	}, mode)
}

export async function syncFile(path) {
	const fh = await open(path, 'r')
	try {
		await fh.sync()
	} finally {
		await fh.close()
	}
}
