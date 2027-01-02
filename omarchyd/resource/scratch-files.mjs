import {execFile, spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {createReadStream, createWriteStream} from 'node:fs'
import {lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat} from 'node:fs/promises'
import {basename, join} from 'node:path'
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

async function scratchSubfolder(folder) {
	const dir = join(folder, SCRATCH_SUBFOLDER)
	await mkdir(dir, {mode: 0o700}).catch((error) => {
		if (error?.code !== 'EEXIST') throw error
	})
	const st = await lstat(dir)
	if (st.isSymbolicLink()) throw new RpcError('PRECONDITION_FAILED', `Scratch can’t use a link for its ${SCRATCH_SUBFOLDER} folder.`)
	if (!st.isDirectory()) throw new RpcError('PRECONDITION_FAILED', `${SCRATCH_SUBFOLDER} in the scratch place isn’t a folder.`)
	return dir
}

function joinedScratch({place, connector, guest}) {
	const folder = place.path
	const call = async (verb, args = {}, timeout = 60_000) => {
		if (!connector?.call) throw new RpcError('PRECONDITION_FAILED', 'That computer can’t receive scratch files.')
		try {
			return await connector.call(place.computerId, verb, {folder, guest, ...args}, timeout)
		} catch (error) {
			if (/Unknown action|doesn’t know|doesn't know/i.test(String(error?.message ?? error))) {
				throw new RpcError('PRECONDITION_FAILED', 'That computer needs a connector update before it can hold scratch files.')
			}
			throw error
		}
	}
	return {
		kind: 'joined',
		folder,
		guest,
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
		async putFile(name, localPath) {
			const file = scratchName(name)
			const fh = await open(localPath, 'r')
			try {
				const size = (await fh.stat()).size
				let offset = 0
				while (offset < size) {
					const buf = Buffer.alloc(Math.min(SCRATCH_CHUNK, size - offset))
					const {bytesRead} = await fh.read(buf, 0, buf.length, offset)
					if (!bytesRead) break
					await this.writeChunk(file, offset, buf.subarray(0, bytesRead))
					offset += bytesRead
				}
			} finally {
				await fh.close()
			}
		},
		async getFile(name, localPath) {
			const file = scratchName(name)
			const size = await this.stat(file)
			const link = await lstat(localPath).catch(() => null)
			const dest = link?.isSymbolicLink() ? await realpath(localPath) : localPath
			const part = `${dest}.part`
			const out = await open(part, 'w', 0o600)
			try {
				let offset = 0
				while (offset < size) {
					const chunk = await this.readChunk(file, offset, Math.min(SCRATCH_CHUNK, size - offset))
					if (!chunk.length) throw new RpcError('BAD_GATEWAY', 'The scratch copy stopped early.')
					await out.write(chunk, 0, chunk.length, offset)
					offset += chunk.length
				}
				if (offset !== size) throw new RpcError('BAD_GATEWAY', 'The scratch copy stopped early.')
			} catch (error) {
				await out.close()
				await rm(part, {force: true})
				throw error
			}
			await out.close()
			await rename(part, dest)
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
		return {kind: 'local', dir: await scratchSubfolder(place.path)}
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
		return joinedScratch({place, connector, guest})
	}
	return null
}

export async function publishScratchFile({place, password, localPath, name, dataDir, putJoined, run}) {
	if (!place || place.kind === 'none' || place.kind === 'server') return localPath
	const file = name || basename(localPath)
	if (place.kind === 'nas') {
		const remote = place.folder ? `${place.folder}/${file}` : file
		await runScratchSmb({place, password, dataDir, command: `put ${localPath} ${remote}`, run})
		return remote
	}
	if (place.kind === 'joined') {
		const work = joinedScratch({place, connector: {call: async (_id, verb, args) => {
			if (verb !== 'scratch-write') throw new Error(verb)
			await putJoined(place.computerId, join(place.path, args.name), Buffer.from(String(args.data ?? ''), 'base64'))
			return {ok: true}
		}}})
		await work.putFile(file, localPath)
		return join(place.path, file)
	}
	return localPath
}

export async function ensureScratchDir(place) {
	if (place?.kind === 'server' && place.path) await mkdir(place.path, {recursive: true, mode: 0o700})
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

export async function copyAcross(from, to) {
	await mkdir(join(to, '..'), {recursive: true, mode: 0o700}).catch(() => {})
	await new Promise((resolve, reject) => {
		const input = createReadStream(from)
		const output = createWriteStream(to, {mode: 0o600})
		input.on('error', reject)
		output.on('error', reject)
		output.on('finish', resolve)
		input.pipe(output)
	})
}

export async function removeLocal(path) {
	await rm(path, {force: true}).catch(() => {})
}

export async function fileSize(path) {
	return (await stat(path)).size
}
