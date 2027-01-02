import {execFile} from 'node:child_process'
import {readFile, realpath, stat, statfs} from 'node:fs/promises'
import os from 'node:os'
import {dirname, isAbsolute, join} from 'node:path'
import {promisify} from 'node:util'

const exec = promisify(execFile)
const QUOTA_ROW = /^(\d+)\*?\s+(\d+)\s+(\d+)(?:\s|$)/

function reading(value) {
	if (!value || value.capacity == null || value.free == null) return null
	const capacity = Number(value.capacity)
	const free = Number(value.free)
	if (!Number.isFinite(capacity) || !Number.isFinite(free)) return null
	return {capacity, free}
}

function diskReading(value) {
	const disk = reading(value)
	if (disk && value.pool) disk.pool = value.pool
	return disk
}

function copyPools(pools) {
	return Object.fromEntries(Object.entries(pools).map(([at, disk]) => [at, disk ? {...disk} : null]))
}

function unescapeMount(value) {
	return value.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
}

export function parseMounts(text) {
	const mounts = []
	for (const line of String(text ?? '').split('\n')) {
		const [source, mount, type, options = ''] = line.trim().split(/\s+/)
		if (type) mounts.push({source: unescapeMount(source), mount: unescapeMount(mount), type, options})
	}
	return mounts
}

export function mountFor(mounts, path) {
	let best = null
	for (const row of mounts) {
		const inside = row.mount === '/' || path === row.mount || path.startsWith(`${row.mount}/`)
		if (inside && (!best || row.mount.length >= best.mount.length)) best = row
	}
	return best
}

export function poolKey({source, mount, type, options = ''}) {
	if (type === 'overlay' && mount === '/' && options.includes('upperdir=')) return 'overlay:/'
	return type === 'zfs' ? source.split('/')[0] : source
}

export function parseQuota(text, {device, mount} = {}) {
	const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean)
	for (let i = 0; i < lines.length; i++) {
		const [name] = lines[i].split(/\s+/)
		if (name !== device && name !== mount) continue
		const rest = lines[i].slice(name.length).trim() || lines[i + 1] || ''
		const hit = QUOTA_ROW.exec(rest)
		if (!hit) continue
		const limit = Number(hit[2]) || Number(hit[3])
		return limit > 0 ? {used: Number(hit[1]) * 1024, limit: limit * 1024} : null
	}
	return null
}

const readProcMounts = () => readFile('/proc/mounts', 'utf8')

async function readUserQuota() {
	try {
		const {stdout} = await exec('quota', ['-u', '-w', String(process.getuid?.() ?? '')], {timeout: 4000})
		return String(stdout)
	} catch (error) {
		return String(error?.stdout ?? '')
	}
}

async function mountsFrom(readMounts) {
	try {
		return parseMounts(await readMounts())
	} catch {
		return []
	}
}

async function nearestFolder(path) {
	for (let dir = path; ; dir = dirname(dir)) {
		try {
			return await realpath(dir)
		} catch (error) {
			if ((error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') || dirname(dir) === dir) throw error
		}
	}
}

async function quotaOf(text, row) {
	if (!text || !row) return null
	const found = parseQuota(text, {device: row.source, mount: row.mount})
	if (found || !row.source.startsWith('/dev/')) return found
	const device = await realpath(row.source).catch(() => row.source)
	return device === row.source ? null : parseQuota(text, {device})
}

async function measure(path, {mounts, quota}) {
	try {
		const fs = await statfs(path)
		const capacity = fs.blocks * fs.bsize
		const free = fs.bavail * fs.bsize
		const row = mountFor(mounts, path)
		const pool = `server:${row ? poolKey(row) : (await stat(path)).dev}`
		const limit = await quotaOf(quota, row)
		if (!limit) return {capacity, free, pool}
		return {capacity: Math.min(capacity, limit.limit), free: Math.min(free, Math.max(0, limit.limit - limit.used)), pool}
	} catch {
		return null
	}
}

export async function readLocalFacts(path, {locations = [], readMounts = readProcMounts, readQuota = readUserQuota} = {}) {
	const [mounts, quota] = await Promise.all([mountsFrom(readMounts), Promise.resolve().then(readQuota).catch(() => '')])
	const world = {mounts, quota}
	const disk = await realpath(path).then((real) => measure(real, world), () => null)
	const pools = {}
	for (const at of locations) {
		if (typeof at !== 'string' || !isAbsolute(at)) continue
		pools[at] = await nearestFolder(at).then((real) => measure(real, world), () => null)
	}
	let free = os.freemem()
	try {
		const text = await readFile('/proc/meminfo', 'utf8')
		const hit = text.match(/^MemAvailable:\s+(\d+)\s+kB/m)
		if (hit) free = Number(hit[1]) * 1024
	} catch {
		free = os.freemem()
	}
	return {
		disk,
		memory: {capacity: os.totalmem(), free},
		...(locations.length ? {pools} : {}),
	}
}

export async function incusStorageDir({root = process.env.INCUS_DIR || '/var/lib/incus', readMounts = readProcMounts} = {}) {
	const pools = join(root, 'storage-pools')
	const usual = join(pools, 'default')
	const mounted = [...new Set((await mountsFrom(readMounts)).map((row) => row.mount).filter((mount) => dirname(mount) === pools))]
	if (mounted.includes(usual)) return usual
	if (await statfs(usual).then(() => true, () => false)) return usual
	return mounted.length === 1 ? mounted[0] : ''
}

export function createFacts({readLocal, readJoined, listJoined, readScratch} = {}) {
	const machines = new Map()
	let revision = 0

	function ensure(id) {
		if (!machines.has(id)) machines.set(id, {id, state: 'missing', scanId: 0, resources: {disk: null, memory: null}, pools: null})
		return machines.get(id)
	}

	function markLeft(id) {
		const row = ensure(id)
		row.slow = false
		if (row.state === 'current' || row.state === 'suspect') row.state = 'suspect'
		else row.state = 'missing'
	}

	function markJoined(id) {
		const row = ensure(id)
		row.state = row.scanId ? 'suspect' : 'missing'
	}

	async function scan(id, locations) {
		const row = ensure(id)
		let raw = null
		try {
			raw = id === 'server' ? await readLocal(locations) : id === 'scratch' ? await readScratch?.(locations) : await readJoined(id, locations)
		} catch {
			raw = null
		}
		row.slow = raw?.slow === true
		if (!raw || raw.unread || (id === 'scratch' && !reading(raw.disk))) {
			row.state = id === 'scratch' ? 'missing' : row.scanId ? 'suspect' : 'missing'
			if (id === 'scratch') row.resources = {disk: null, memory: null}
			return snapshot().machines[id]
		}
		revision += 1
		row.scanId = revision
		row.resources = {disk: diskReading(raw.disk), memory: reading(raw.memory)}
		const pools = Object.entries(raw.pools ?? {}).map(([at, disk]) => [at, diskReading(disk)])
		row.pools = pools.length ? Object.fromEntries(pools) : null
		row.state = 'current'
		return snapshot().machines[id]
	}

	async function scanAll(locations = {}) {
		await scan('server', locations.server)
		const joined = listJoined ? await listJoined() : []
		for (const id of joined) await scan(id, Object.hasOwn(locations, id) ? locations[id] : undefined)
		return snapshot()
	}

	function forget(id) {
		machines.delete(id)
	}

	function snapshot() {
		const out = {revision, machines: {}}
		for (const [id, row] of machines) {
			out.machines[id] = {
				id,
				state: row.state,
				scanId: row.scanId,
				resources: {
					disk: row.resources.disk ? {...row.resources.disk} : null,
					memory: row.resources.memory ? {...row.resources.memory} : null,
				},
				...(row.pools ? {pools: copyPools(row.pools)} : {}),
				...(row.slow ? {slow: true} : {}),
			}
		}
		return out
	}

	return {scan, scanAll, markLeft, markJoined, forget, snapshot, revision: () => revision}
}
