import {lstat, readlink, realpath} from 'node:fs/promises'
import {posix} from 'node:path'

import {readJsonState, writeAtomic} from '../atomic.mjs'
import {checkNasPassword, cleanMountNas} from '../nas.mjs'
import {RpcError} from '../rpc.mjs'

const KINDS = new Set(['server', 'joined', 'nas'])
const NAS_FIELDS = ['kind', 'host', 'share', 'folder', 'username']

const PROTECTED = ['/etc', '/boot', '/proc', '/sys', '/dev', '/usr', '/bin', '/sbin', '/run', '/var/lib', '/var/log', '/root']
const MAC_ALIAS = /^\/private(\/(?:etc|var|tmp))(?=\/|$)/

const inside = (path, root) => path === root || path.startsWith(`${root}/`)

function guarded(path) {
	if (path.startsWith('/lib')) return true
	return !inside(path, '/run/media') && PROTECTED.some((root) => inside(path, root))
}

export function checkScratchPath(path, {joined = false, code = 'BAD_REQUEST'} = {}) {
	if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) throw new RpcError(code, 'Choose a folder for scratch.')
	const parts = path.split('/').filter(Boolean)
	if (parts.includes('..')) throw new RpcError(code, 'A scratch folder path can’t contain “..”.')
	if (parts.some((part) => part.startsWith('.'))) throw new RpcError(code, 'Scratch can’t use a hidden folder.')
	const clean = `/${parts.join('/')}`
	if (guarded(clean) || (joined && guarded(clean.replace(MAC_ALIAS, '$1')))) throw new RpcError(code, 'Scratch can’t use that system folder.')
	return clean
}

async function resolveMissing(path, hops = 0) {
	try {
		return await realpath(path)
	} catch (error) {
		if (error?.code === 'ELOOP' || hops > 40) throw error
	}
	const parent = posix.dirname(path)
	if (parent === path) return path
	const link = await lstat(path).then((st) => st.isSymbolicLink(), () => false)
	const base = await resolveMissing(parent, hops)
	if (!link) return posix.join(base, posix.basename(path))
	return resolveMissing(posix.resolve(base, await readlink(path)), hops + 1)
}

export async function checkServerScratchPath(path, {code = 'BAD_REQUEST'} = {}) {
	const clean = checkScratchPath(path, {code})
	let real
	try {
		real = await resolveMissing(clean)
	} catch {
		throw new RpcError(code, 'That scratch folder can’t be reached.')
	}
	checkScratchPath(real, {code})
	return real
}

function text(value) {
	const out = String(value ?? '').trim()
	return out || ''
}

export function createScratch({file, secretsFile, unmountNas = null, checkJoined = null}) {
	let saved = {kind: 'none'}
	let password = ''
	let queue = Promise.resolve()

	const serial = (fn) => (...args) => {
		const next = queue.then(() => fn(...args))
		queue = next.catch(() => {})
		return next
	}

	async function load() {
		const read = await readJsonState(file, {label: 'resource scratch'})
		if (read.status === 'ok' && read.value && typeof read.value === 'object') saved = read.value.kind ? read.value : {kind: 'none'}
		const secret = await readJsonState(secretsFile, {label: 'resource scratch secret'})
		const stored = secret.status === 'ok' && typeof secret.value?.password === 'string' ? secret.value.password : ''
		password = saved.kind === 'nas' ? stored : ''
		if (stored && !password && read.status !== 'damaged') await saveSecret('')
		return get()
	}

	function get() {
		if (!saved || saved.kind === 'none' || !saved.kind) return {kind: 'none'}
		const out = {kind: saved.kind}
		if (saved.path) out.path = saved.path
		if (saved.computerId) out.computerId = saved.computerId
		if (saved.host) out.host = saved.host
		if (saved.share) out.share = saved.share
		if (saved.folder) out.folder = saved.folder
		if (saved.username) out.username = saved.username
		return out
	}

	function nasPassword(input, next) {
		const given = input.password == null ? '' : checkNasPassword(input.password)
		const same = saved.kind === 'nas' && saved.host === next.host && saved.username === next.username
		const chosen = given || (same ? password : '')
		if (!chosen) throw new RpcError('BAD_REQUEST', 'Enter the NAS password for scratch.')
		return chosen
	}

	const saveSecret = (value) => writeAtomic(secretsFile, `${JSON.stringify(value ? {password: value} : {}, null, 2)}\n`)
	const savePlace = (value) => writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`)

	async function set(input = {}) {
		const kind = text(input.kind)
		if (kind === 's3' || kind === 'gdrive') throw new RpcError('BAD_REQUEST', 'Scratch can’t use S3 or Google Drive.')
		if (!KINDS.has(kind)) throw new RpcError('BAD_REQUEST', 'Choose this server, a joined computer, or a NAS share for scratch.')
		const next = {kind}
		let nextPassword = ''
		if (kind === 'server') {
			next.path = text(input.path)
			if (!next.path.startsWith('/')) throw new RpcError('BAD_REQUEST', 'Choose a folder on this server for scratch.')
			await checkServerScratchPath(next.path)
		} else if (kind === 'joined') {
			next.computerId = text(input.computerId)
			next.path = text(input.path)
			next.path = next.path.replace(/\/+$/, '') || '/'
			if (!next.computerId || !next.path.startsWith('/') || next.path === '/' || next.path.split('/').some((part) => part === '.' || part === '..')) throw new RpcError('BAD_REQUEST', 'Choose a joined computer and a folder on it for scratch.')
			checkScratchPath(next.path, {joined: true})
			await checkJoined?.(next)
		} else {
			Object.assign(next, cleanMountNas(input))
			nextPassword = nasPassword(input, next)
		}
		const changed = nextPassword !== password || NAS_FIELDS.some((key) => (saved[key] ?? '') !== (next[key] ?? ''))
		if (saved.kind === 'nas' && changed) await unmountNas?.()
		const leaving = saved.kind === 'nas' && kind !== 'nas'
		if (kind === 'nas') await saveSecret(nextPassword)
		await savePlace(next)
		saved = next
		password = nextPassword
		if (leaving) await saveSecret('')
		return get()
	}

	async function clear() {
		await unmountNas?.()
		saved = {kind: 'none'}
		password = ''
		await savePlace(saved)
		await saveSecret('')
		return get()
	}

	function secret() {
		return password
	}

	return {load, get, set: serial(set), clear: serial(clear), secret}
}
