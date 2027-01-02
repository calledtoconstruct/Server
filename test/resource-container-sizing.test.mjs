import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const FAR = 'def456def456'
const THIRD = 'abc123abc123'
const FILE = 'web--20260101T000000Z.tar.gz'
const STORE = '/var/lib/incus/storage-pools/default'
const MIB = 1024 ** 2
const OWNER = {auth: {userId: 'owner', role: 'owner'}}
const MEMBER = {auth: {userId: 'member', role: 'member'}}

const row = (name, config = {}) => ({name, type: 'container', status: 'Stopped', config, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}})
const disk = (amount, at) => ({resource: 'disk', amount, at})

async function until(check) {
	const end = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
}

async function env(t, {host = 'server', dest = null, local = 0, remote = 0, stored = {}, config = {}, approve = false, storeError = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-sizing-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const backups = join(root, 'backups')
	const dataDir = join(root, 'data')
	await mkdir(backups)
	await mkdir(dataDir)
	if (local) await writeFile(join(backups, FILE), Buffer.alloc(local, 'a'))
	if (dest) await writeFile(join(dataDir, 'container-backup-places.json'), JSON.stringify({places: {[host]: {web: {customize: true, dest}}}}))
	const copies = new Map([FAR, THIRD].map((id) => [id, new Map(stored[id] ? [[FILE, Buffer.alloc(stored[id], 'a')]] : [])]))
	const seen = {held: [], finished: [], fetched: [], calls: []}
	const state = {offline: new Set()}
	const rowsOn = (id) => (id === host ? [row('web', config)] : [])
	const containers = createContainers({
		dataDir,
		backupsDir: backups,
		allowBackups: async () => {},
		storageDir: async () => STORE,
		systemStore: {
			listGuestBackups: async () => {
				if (storeError) throw storeError
				return remote ? [{id: FILE, file: FILE, sizeBytes: remote, size: remote}] : []
			},
			fetchGuestBackup: async ({id, path}) => {
				seen.fetched.push(id)
				if (!remote) throw new RpcError('NOT_FOUND', 'That backup is not on the remote store')
				await writeFile(path, Buffer.alloc(remote, 'a'))
				return {fetched: true}
			},
		},
		resourceGate: {
			hold: async (proposal) => {
				seen.held.push(proposal)
				if (!approve) throw new RpcError('PRECONDITION_FAILED', 'reached the gate')
				return 'job-1'
			},
			finish: async (job) => {
				seen.finished.push(job)
			},
		},
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify(rowsOn('server'))
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			return ''
		},
		connector: {
			list: async () => [FAR, THIRD].map((id) => ({id, name: id, online: !state.offline.has(id), allowed: {containers: true}, on: {containers: true}})),
			call: async (id, verb, args) => {
				seen.calls.push({id, verb, args})
				const files = copies.get(id)
				const have = files.get(args?.file)
				if (verb === 'lxc-list') return JSON.stringify(rowsOn(id))
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-backups') return JSON.stringify([...files].map(([file, body]) => ({file, name: 'web', createdAt: '2026-01-01T00:00:00Z', size: body.length})))
				if (verb === 'lxc-backup-put') {
					files.set(args.file, Buffer.concat([have ?? Buffer.alloc(0), Buffer.from(args.data, 'base64')]))
					return JSON.stringify({ok: true})
				}
				if (verb === 'lxc-delete-backup') {
					files.delete(args.file)
					return JSON.stringify({ok: true})
				}
				if (verb === 'lxc-restore-backup' || verb === 'lxc-start') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup-stat' || verb === 'lxc-backup-chunk') {
					if (!have) throw new Error('No such backup')
					if (verb === 'lxc-backup-stat') return JSON.stringify({file: args.file, size: have.length})
					const part = have.subarray(args.offset, args.offset + args.length)
					return JSON.stringify({data: part.toString('base64'), bytes: part.length})
				}
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	const call = (name, input, ctx = OWNER) => containers.procedures[name].run(input, ctx)
	const restore = (input = {}, ctx = OWNER) => call('containers.restoreBackup', {file: FILE, as: 'copy', ...input}, ctx)
	const held = async (input) => {
		seen.held.length = 0
		await assert.rejects(restore(input), /reached the gate/)
		assert.equal(seen.held.length, 1)
		assert.equal(seen.held[0].operation, 'container.restore')
		return seen.held[0]
	}
	return {backups, seen, state, call, restore, held}
}

test('a restore checks its input, host, and owner before the hold', async (t) => {
	const e = await env(t, {dest: THIRD, stored: {[THIRD]: 300}})
	await assert.rejects(e.restore({file: '../elsewhere'}), {code: 'BAD_REQUEST', message: 'No such backup'})
	await assert.rejects(e.restore({as: 'Not Valid'}), {code: 'BAD_REQUEST'})
	await assert.rejects(e.restore({hostId: 'nowhere'}), {code: 'BAD_REQUEST'})
	await assert.rejects(e.restore({}, MEMBER), {code: 'FORBIDDEN'})
	e.state.offline.add(THIRD)
	await assert.rejects(e.restore(), {code: 'PRECONDITION_FAILED', message: /off or not responding/})
	e.state.offline.add(FAR)
	await assert.rejects(e.restore({hostId: FAR}), {code: 'PRECONDITION_FAILED', message: /host is gone/})
	assert.deepEqual(e.seen.held, [])
	assert.equal(e.seen.calls.some((c) => c.verb === 'lxc-backup-stat' || c.verb === 'lxc-backups'), false)
})

test('a local backup is sized from its file', async (t) => {
	const e = await env(t, {local: 200, remote: 200})
	const proposal = await e.held()
	assert.equal(proposal.machineId, 'server')
	assert.deepEqual(proposal.claims, [disk(200, STORE)])
})

test('a backup kept only in the system store is sized there and claims its local copy', async (t) => {
	const e = await env(t, {remote: 500})
	const proposal = await e.held()
	assert.equal(proposal.machineId, 'server')
	assert.deepEqual(proposal.claims, [disk(500, e.backups), disk(500, STORE)])
	assert.deepEqual(e.seen.fetched, [])
})

test('a restore from the system store fetches after the hold and releases it', async (t) => {
	const e = await env(t, {remote: 500, approve: true})
	assert.deepEqual(await e.restore(), {name: 'copy'})
	assert.deepEqual(e.seen.fetched, [FILE])
	await until(() => e.seen.finished.length === 1)
	assert.equal(e.seen.held.length, 1)
})

test('a restore on a joined computer is charged to that computer', async (t) => {
	const e = await env(t, {host: FAR, stored: {[FAR]: 400}})
	for (const input of [{}, {hostId: FAR}]) {
		const proposal = await e.held(input)
		assert.equal(proposal.machineId, FAR)
		assert.deepEqual(proposal.claims, [disk(400, 'containers')])
	}
})

test('a backup on a third computer is sized there and claims the host copy', async (t) => {
	const e = await env(t, {host: FAR, dest: THIRD, stored: {[THIRD]: 700}})
	const proposal = await e.held()
	assert.equal(proposal.machineId, FAR)
	assert.deepEqual(proposal.claims, [disk(700, 'containers'), disk(700, 'containers')])
	assert.equal(e.seen.calls.some((c) => c.verb === 'lxc-backup-put'), false)
})

test('a joined backup restored on this server claims the copy in the backups folder', async (t) => {
	const e = await env(t, {dest: THIRD, stored: {[THIRD]: 600}})
	const proposal = await e.held()
	assert.equal(proposal.machineId, 'server')
	assert.deepEqual(proposal.claims, [disk(600, e.backups), disk(600, STORE)])
})

test('a server backup restored on a joined computer claims the host copy', async (t) => {
	const e = await env(t, {host: FAR, dest: 'system', local: 250})
	const proposal = await e.held()
	assert.equal(proposal.machineId, FAR)
	assert.deepEqual(proposal.claims, [disk(250, 'containers'), disk(250, 'containers')])
})

test('a copy already on the host is not claimed again', async (t) => {
	const e = await env(t, {host: FAR, dest: THIRD, stored: {[THIRD]: 700, [FAR]: 700}})
	assert.deepEqual((await e.held()).claims, [disk(700, 'containers')])
})

test('a restore across computers copies after the hold and releases it', async (t) => {
	const e = await env(t, {host: FAR, dest: THIRD, stored: {[THIRD]: 700}, approve: true})
	assert.deepEqual(await e.restore(), {name: 'copy'})
	await until(() => e.seen.finished.length === 1)
	assert.equal(e.seen.held.length, 1)
	assert.deepEqual(e.seen.calls.filter((c) => c.verb === 'lxc-restore-backup').map((c) => c.id), [FAR])
})

test('an unknown backup is not found before the hold', async (t) => {
	for (const setup of [{}, {host: FAR}, {host: FAR, dest: THIRD}, {dest: THIRD}, {host: FAR, dest: 'system'}, {host: FAR, dest: THIRD, local: 100}]) {
		const e = await env(t, setup)
		await assert.rejects(e.restore(), {code: 'NOT_FOUND'}, JSON.stringify(setup))
		assert.deepEqual(e.seen.held, [])
	}
})

test('an unreadable system store is not reported as a missing backup', async (t) => {
	const e = await env(t, {storeError: new RpcError('BAD_GATEWAY', 'The store is unreachable')})
	await assert.rejects(e.restore(), {code: 'BAD_GATEWAY', message: 'The store is unreachable'})
	assert.deepEqual(e.seen.held, [])
})

test('a container start claims the memory limit it was given', async (t) => {
	const cases = [
		['4096MiB', 4096 * MIB],
		['4GiB', 4096 * MIB],
		['512MB', 512e6],
		['2GB', 2e9],
		[String(3000 * MIB), 3000 * MIB],
		[undefined, 1024 * MIB],
		['50%', 1024 * MIB],
	]
	for (const [limit, amount] of cases) {
		const e = await env(t, {config: limit ? {'limits.memory': limit} : {}})
		await assert.rejects(e.call('containers.start', {name: 'web'}), /reached the gate/)
		assert.deepEqual(e.seen.held, [{operation: 'container.start', machineId: 'server', claims: [{resource: 'memory', amount}]}], String(limit))
	}
	const far = await env(t, {host: FAR, config: {'limits.memory': '3GiB'}})
	await assert.rejects(far.call('containers.start', {name: 'web'}), /reached the gate/)
	assert.deepEqual(far.seen.held, [{operation: 'container.start', machineId: FAR, claims: [{resource: 'memory', amount: 3072 * MIB}]}])
})
