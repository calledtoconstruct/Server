import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import fs, {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import os from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {likeKindClaims, moveClaims, moveWorkClaims} from '../omarchyd/resource/claims.mjs'
import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate, sharesScratchPool} from '../omarchyd/resource/evaluate.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'
import {createMoveSequence} from '../omarchyd/resource/move-sequence.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {assertSameBytes, channelKey, fakeChannel, sha256} from './scratch-channel-fixture.mjs'

const SOURCE = 'abc123abc123'
const DEST = 'def456def456'
const HOLD = 'aaa111aaa111'
const joined = {kind: 'joined', computerId: HOLD, path: '/mnt/scratch'}
const buffers = {disk: {fixed: 1}, memory: {fixed: 1}}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
const usesScratch = (proposal) => (proposal.steps ?? []).some((step) => step.machineId === 'scratch')
const refused = (message = 'refused here') => new RpcError('BAD_GATEWAY', message)

async function tempDir(t) {
	const dir = await realpath(await mkdtemp(join(os.tmpdir(), 'scratch-failures-')))
	t.after(() => rm(dir, {recursive: true, force: true}))
	return dir
}

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		const found = await fn()
		if (found) return found
		await tick()
	}
	assert.fail('timed out')
}

async function ledgerIn(t) {
	const ledger = createLedger({file: join(await tempDir(t), 'ledger.json')})
	await ledger.load()
	return ledger
}

async function ledgerGate(t, {scratch = true, exchange = false} = {}) {
	const ledger = await ledgerIn(t)
	const real = createGate({facts: {scan: async () => {}}, ledger, commit: async () => ({}), evaluateOnly: () => ({verdict: 'approve', reasons: []})})
	const state = {ledger, ids: [], finished: 0}
	state.gate = {
		...real,
		preview: async (proposal) => (exchange && scratch && !usesScratch(proposal) ? {verdict: 'reject', reasons: ['scratch']} : {verdict: 'approve', reasons: []}),
		hold: async (proposal) => {
			const chosen = scratch && proposal.scratchProposal ? proposal.scratchProposal : proposal
			const {id} = await ledger.recordApprove(chosen, 1)
			state.ids.push(id)
			return id
		},
		finish: async (id) => {
			await real.finish(id)
			state.finished++
		},
		usesScratch: () => scratch,
	}
	state.job = () => ledger.job(state.ids.at(-1))
	return state
}

function watchFs(t, name, hook) {
	const real = fs.promises[name]
	fs.promises[name] = async (...args) => {
		await hook(...args)
		return real(...args)
	}
	syncBuiltinESMExports()
	t.after(() => {
		fs.promises[name] = real
		syncBuiltinESMExports()
	})
}

async function watchSyncs(t, hook) {
	const real = fs.promises.open
	fs.promises.open = async (path, ...rest) => {
		const fh = await real(path, ...rest)
		const sync = fh.sync.bind(fh)
		fh.sync = async () => {
			await hook(String(path))
			return sync()
		}
		return fh
	}
	syncBuiltinESMExports()
	t.after(() => {
		fs.promises.open = real
		syncBuiltinESMExports()
	})
}

const agent = (id, ability) => ({id, name: id === HOLD ? 'Holder' : id, online: true, allowed: {manage: true, [ability]: true}, on: {manage: true, [ability]: true}})
const vmKey = (id, backupId, name) => channelKey(id, {store: 'vm', backupId, name})
const guestKey = (id, name) => channelKey(id, {store: 'guest', name})
const heldOn = (channel) => [...channel.files.keys()].filter((key) => key.startsWith(HOLD)).map((key) => key.split(':').at(-1)).sort()
const ATTEMPT = /^move-abcd1234-[0-9a-f]+-/
const logical = (names) => names.map((name) => name.replace(ATTEMPT, '')).sort()

function vmConnector(channel, on, backup = {}) {
	return {
		list: async () => [SOURCE, DEST, HOLD].map((id) => agent(id, 'vms')),
		pullBackup: (...args) => channel.pullBackup(...args),
		pushBackup: (...args) => channel.pushBackup(...args),
		call: async (id, verb, args = {}) => {
			if (on[verb]) {
				const answer = await on[verb](id, args)
				if (answer !== undefined) return answer
			}
			const scratched = await channel.call(id, verb, args)
			if (scratched !== undefined) return scratched
			if (verb === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, threads: 4, memoryMb: 8192}
			if (verb === 'vm-state') return {'omarchy-abcd1234': 'shut off'}
			if (verb === 'vm-migrate-probe') return {ok: true}
			const prefix = vmKey(id, args.backupId, '')
			const files = () => [...channel.files].filter(([k]) => k.startsWith(prefix)).map(([k, body]) => [k.slice(prefix.length), body])
			if (verb === 'vm-backup') for (const [name, body] of Object.entries(backup)) channel.files.set(prefix + name, body)
			if (verb === 'vm-backup-files') return {files: files().map(([name, body]) => ({name, size: body.length}))}
			if (verb === 'vm-backup-chunk') return channel.slice(prefix + args.name, args.offset, args.length)
			if (verb === 'vm-backup-put') channel.put(prefix + args.name, args.offset, Buffer.from(args.data, 'base64'))
			if (verb === 'vm-backup-delete') for (const [name] of files()) channel.files.delete(prefix + name)
			return 'ok'
		},
	}
}

const disk = (id, file) => ({id, file, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8})
const machine = (id, disks, extra = {}) => ({
	id, name: id, osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'stopped', hostId: 'server',
	layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks}, ...extra,
})

async function moveEnv(t, {local = false, from = SOURCE, direct = true, channel = fakeChannel(), name = 'abcd1234'} = {}) {
	const root = await tempDir(t)
	const data = join(root, 'data')
	const scratch = join(root, 'scratch')
	const catalog = join(root, 'catalog.json')
	const image = Buffer.from('catalog image')
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: sha256(image), sizeMb: 1, adminGroup: 'sudo'}]}))
	const guest = join(data, 'machines', 'vms', 'abcd1234')
	const body = randomBytes(3000)
	const place = local ? {kind: 'server', path: scratch} : joined
	await mkdir(guest, {recursive: true})
	await mkdir(scratch)
	if (from === 'server') await writeFile(join(guest, 'disk.qcow2'), body)
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [machine('abcd1234', [disk('disk0', from === 'server' ? join(guest, 'disk.qcow2') : 'disk.qcow2')], {hostId: from, name})]}))
	channel.files.set(guestKey(SOURCE, 'disk.qcow2'), body)
	const state = {local: {}, on: {
		'vm-guest-files': (id, args) => JSON.stringify(direct
			? {ready: true, files: args.disks.map((d) => ({name: `${d.id}.qcow2`, file: d.file, size: body.length, stamp: '1:2:3', ...(args.hash ? {sha256: sha256(body)} : {})}))}
			: {ready: false, files: []}),
	}}
	const g = await ledgerGate(t)
	const machines = createMachines({
		dataDir: data,
		catalogUrl: `file://${catalog}`,
		catalogTtlMs: 0,
		fetchImpl: async () => new Response(image, {status: 200, headers: {'content-length': String(image.length)}}),
		run: async (cmd, args = [], opts) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts?.input}).toString()
			const verb = cmd === 'virsh' ? (args[0] === '-c' ? args[2] : args[0]) : args[0]
			const answer = await state.local[verb]?.(args)
			if (answer !== undefined) return answer
			if (cmd === 'qemu-img' && verb === 'info') return '{"format":"qcow2"}'
			if (cmd === 'qemu-img' && verb === 'convert') return await writeFile(args.at(-1), await readFile(args.at(-2))), ''
			if (cmd === 'virsh') return verb === 'list' ? ` Id   Name   State\n------------------\n${from === 'server' ? ' -    omarchy-abcd1234   shut off\n' : ''}` : '10\n'
			return ''
		},
		kvmDevice: join(root, 'kvm'),
		resourceScratch: () => place,
		resourceGate: g.gate,
		connector: vmConnector(channel, state.on, {'disk0.qcow2': body, 'machine.json': Buffer.from('{}')}),
	})
	await machines.ready
	const work = join(scratch, 'modc-scratch')
	const stages = async () => (await readdir(work).catch(() => [])).map((entry) => join(work, entry))
	const stage = async () => (await stages())[0] ?? join(work, 'missing')
	const input = (to = DEST) => ({id: 'abcd1234', hostId: to, mode: 'offline'})
	const left = async () => (local ? (await Promise.all((await stages()).map((dir) => readdir(dir)))).flat().sort() : logical(heldOn(channel)))
	const kept = async () => (local
		? (await Promise.all((await stages()).map(async (dir) => (await readdir(dir)).map((entry) => [join(dir, entry), sha256(readFileSync(join(dir, entry)))])))).flat().sort()
		: heldOn(channel).map((entry) => [entry, sha256(channel.files.get(channel.scratchKey(HOLD, entry)))]))
	const create = async () => {
		const done = g.finished
		const {id} = await machines.procedures['machines.create'].run({name: 'Fresh', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false, hostId: DEST})
		await until(() => g.finished > done)
		return JSON.parse(await readFile(join(data, 'machines', 'machines.json'), 'utf8')).machines.find((m) => m.id === id)
	}
	const staged = () => [...channel.files.keys()].filter((key) => key.includes(':vm:'))
	const failImport = () => {
		state.on['vm-backup-import'] = () => {
			throw refused('import refused')
		}
		state.local.convert = (args) => {
			if (args.at(-1).startsWith(guest)) throw refused('import refused')
		}
	}
	const failRemoval = () => {
		let tried = false
		state.on['vm-undefine'] = (id) => {
			if (id !== SOURCE) return
			tried = true
			throw refused('removal refused')
		}
		state.on['vm-state'] = (id) => (tried && id === SOURCE ? {'omarchy-abcd1234': 'running'} : undefined)
		state.local.undefine = () => {
			tried = true
			throw refused('removal refused')
		}
		state.local.list = () => (tried ? ' Id   Name   State\n------------------\n 1    omarchy-abcd1234   running\n' : undefined)
	}
	const heal = () => {
		delete state.on['vm-undefine']
		delete state.on['vm-state']
		state.local = {}
	}
	return {data, scratch, stage, stages, kept, create, heal, place, body, channel, machines, state, g, input, left, staged, failImport, failRemoval, move: (to) => machines.procedures['machines.move'].run(input(to), {auth: {}})}
}

const ROUTES = [
	{name: 'direct', from: SOURCE, direct: true, to: DEST},
	{name: 'direct home', from: SOURCE, direct: true, to: 'server'},
	{name: 'copied', from: SOURCE, direct: false, to: DEST},
	{name: 'copied home', from: SOURCE, direct: false, to: 'server'},
	{name: 'from server', from: 'server', to: DEST},
]

test('a scratch move that fails with its source intact removes the copy and finishes', async (t) => {
	for (const local of [true, false]) {
		for (const route of ROUTES) {
			const env = await moveEnv(t, {local, ...route})
			env.failImport()
			await assert.rejects(env.move(route.to), /import refused/)
			assert.equal(env.channel.verbs().includes('vm-backup'), route.from === SOURCE && !route.direct, route.name)
			assert.deepEqual(await env.left(), [], route.name)
			assert.deepEqual(env.staged(), [], route.name)
			assert.equal(env.g.job().state, 'confirmed', route.name)
		}
	}
})

test('a finished move between joined computers clears its local scratch copy', async (t) => {
	const env = await moveEnv(t, {local: true})
	await env.move(DEST)
	assert.deepEqual(await env.left(), [])
	assert.equal(env.g.job().state, 'confirmed')
})

test('a scratch move that fails while copying removes the partial copy', async (t) => {
	for (const local of [true, false]) {
		for (const direct of [true, false]) {
			const channel = fakeChannel({old: [HOLD]})
			const env = await moveEnv(t, {local, direct, channel})
			if (local) {
				if (direct) env.state.on['vm-guest-files'] = ((answer) => (id, args) => answer(id, args).replace(sha256(env.body), '0'.repeat(64)))(env.state.on['vm-guest-files'])
				else {
					const pull = channel.pullBackup
					channel.pullBackup = async (id, spec, write) => {
						if (spec.name === 'machine.json') throw refused('copy refused')
						return pull(id, spec, write)
					}
				}
			} else {
				const write = channel.call
				channel.call = async (id, verb, args) => {
					const row = await write(id, verb, args)
					if (verb === 'scratch-write' && args.name.endsWith('disk0.qcow2')) throw refused('copy refused')
					return row
				}
			}
			await assert.rejects(env.move(DEST), /copy refused|did not verify/)
			assert.deepEqual(await env.left(), [])
			assert.deepEqual(env.staged(), [])
			assert.equal(env.g.job().state, 'confirmed')
		}
	}
	for (const verb of ['scratch-convert', 'scratch-write']) {
		const channel = fakeChannel()
		const env = await moveEnv(t, {from: 'server', channel})
		const call = channel.call
		channel.call = async (id, name, args) => {
			const row = await call(id, name, args)
			if (name === verb) throw refused('copy refused')
			return row
		}
		await assert.rejects(env.move(DEST), /copy refused/)
		assert.deepEqual(await env.left(), [], verb)
	}
})

test('a scratch move that fails after trying to remove its source keeps the copy unresolved', async (t) => {
	for (const local of [true, false]) {
		for (const route of ROUTES) {
			const env = await moveEnv(t, {local, ...route})
			env.failRemoval()
			const shown = shownErrors(env.machines)
			const error = await env.move(route.to).catch((caught) => caught)
			assert.match(error.message, /refused|could not be removed/)
			assert.deepEqual(await env.left(), ['disk0.qcow2', 'machine.json'], route.name)
			const job = env.g.job()
			assert.equal(job.state, 'unresolved', route.name)
			assert.ok(job.note.includes(local ? await env.stage() : '/mnt/scratch/modc-scratch'), job.note)
			if (!local) assert.ok(job.note.includes('Holder') && heldOn(env.channel).every((entry) => ATTEMPT.test(entry) && job.note.includes(`${ATTEMPT.exec(entry)[0]}*`)), job.note)
			assert.ok(error.message.includes(job.note), error.message)
			assert.equal(shown.length, 1)
			assert.ok(shown[0].includes(job.note), shown[0])
		}
	}
})

function shownErrors(manager) {
	const shown = []
	manager.bindJobs({begin: async () => ({id: 'transfer-1'}), progress: async () => {}, finish: async (_auth, _id, ok, error) => void (ok || shown.push(error))})
	return shown
}

test('later scratch work leaves a kept move copy alone after its job is released', async (t) => {
	for (const local of [true, false]) {
		for (const route of [ROUTES[0], ROUTES[2], ROUTES[4]]) {
			const env = await moveEnv(t, {local, ...route})
			env.failRemoval()
			await assert.rejects(env.move(route.to), /refused|could not be removed/)
			const kept = await env.kept()
			assert.equal(kept.length, 2)
			await env.g.gate.release(env.g.job().id)
			env.heal()

			assert.equal((await env.create()).errorMessage, undefined)
			assert.deepEqual(await env.kept(), kept, route.name)

			const refuse = () => {
				throw refused('early refusal')
			}
			if (route.from === 'server') env.state.local[local ? 'convert' : 'info'] = refuse
			else env.state.on[route.direct ? 'vm-guest-files' : 'vm-backup'] = ((answer) => (id, args) => (route.direct && !args.hash ? answer(id, args) : refuse()))(env.state.on['vm-guest-files'])
			await assert.rejects(env.move(route.to), /early refusal/)
			assert.deepEqual(await env.kept(), kept, route.name)
			env.heal()
			delete env.state.on['vm-backup']
			if (route.direct) env.state.on['vm-guest-files'] = (id, args) => JSON.stringify({ready: true, files: args.disks.map((d) => ({name: `${d.id}.qcow2`, file: d.file, size: env.body.length, stamp: '1:2:3', ...(args.hash ? {sha256: sha256(env.body)} : {})}))})

			await env.move(route.to)
			assert.equal(env.g.job().state, 'confirmed')
			assert.deepEqual(await env.kept(), kept, route.name)
		}
	}
})

test('a remote create through joined scratch uses its own names', async (t) => {
	const env = await moveEnv(t)
	for (const name of ['disk0.qcow2', 'testos-amd64.qcow2']) env.channel.files.set(env.channel.scratchKey(HOLD, name), Buffer.from('older copy'))
	const before = await env.kept()
	assert.equal((await env.create()).errorMessage, undefined)
	assert.deepEqual(await env.kept(), before)
	const used = env.channel.calls.filter((call) => call.verb.startsWith('scratch-')).flatMap((call) => [call.args.name, call.args.src, call.args.dest]).filter(Boolean)
	assert.ok(used.length > 0)
	for (const name of [...used, ...env.channel.streams.filter((s) => s.spec.store === 'scratch').map((s) => s.spec.name)]) assert.match(name, /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,179}$/)
})

const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}

async function containerEnv(t, {local = false} = {}) {
	const root = await tempDir(t)
	const backups = join(root, 'backups')
	const scratch = join(root, 'scratch')
	await mkdir(backups)
	await mkdir(scratch)
	const channel = fakeChannel()
	const place = local ? {kind: 'server', path: scratch} : joined
	const state = {fail: ''}
	const check = (verb) => {
		if (state.fail === verb) throw refused(`${verb} refused`)
	}
	const g = await ledgerGate(t)
	const key = (id, name) => channelKey(id, {store: 'lxc', name})
	const containers = createContainers({
		backupsDir: backups,
		allowBackups: async () => {},
		resourceScratch: () => place,
		resourceGate: g.gate,
		exportScratch: async (_instance, file, work) => {
			await work.writeChunk(file, 0, 'export-bytes')
			check('export')
		},
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'export') await writeFile(args[2], 'export-bytes')
			check(args[0])
			return ''
		},
		connector: {
			list: async () => [DEST, HOLD].map((id) => agent(id, 'containers')),
			pullBackup: channel.pullBackup,
			pushBackup: channel.pushBackup,
			call: async (id, verb, args = {}) => {
				const scratched = await channel.call(id, verb, args)
				if (scratched !== undefined) return scratched
				check(verb)
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-backup-put') channel.put(key(id, args.file), args.offset, Buffer.from(args.data, 'base64'))
				if (verb === 'lxc-backup-stat') {
					if (!channel.files.has(key(id, args.file))) throw new Error('No such backup')
					return JSON.stringify({size: channel.files.get(key(id, args.file)).length})
				}
				if (verb === 'lxc-backup-chunk') return JSON.stringify(channel.slice(key(id, args.file), args.offset, args.length))
				return JSON.stringify({ok: true})
			},
		},
	})
	const input = {kind: 'container', name: 'web', hostId: 'server', toHostId: DEST, mode: 'offline'}
	const work = join(scratch, 'modc-scratch')
	const left = async () => (local ? (await readdir(work).catch(() => [])).sort() : heldOn(channel))
	return {containers, g, state, place, work, input, left, move: () => containers.procedures['containers.move'].run(input)}
}

test('a container move that fails with its source intact removes the scratch copy', async (t) => {
	for (const local of [true, false]) {
		for (const fail of ['export', 'lxc-restore-backup']) {
			const env = await containerEnv(t, {local})
			env.state.fail = fail
			await assert.rejects(env.move(), /refused/)
			assert.deepEqual(await env.left(), [], fail)
			assert.equal(env.g.job().state, 'confirmed')
		}
	}
})

test('a container move that fails while deleting its source keeps the copy unresolved', async (t) => {
	for (const local of [true, false]) {
		const env = await containerEnv(t, {local})
		env.state.fail = 'delete'
		const shown = shownErrors(env.containers)
		const error = await env.move().catch((caught) => caught)
		assert.match(error.message, /delete refused/)
		const left = await env.left()
		assert.equal(left.length, 2)
		const job = env.g.job()
		assert.equal(job.state, 'unresolved')
		assert.ok(job.note.includes(local ? join(env.work, left[0]) : '/mnt/scratch/modc-scratch'), job.note)
		assert.ok(job.note.includes(left[0]), job.note)
		if (!local) assert.ok(job.note.includes('Holder'), job.note)
		assert.ok(error.message.includes(job.note), error.message)
		assert.equal(shown.length, 1)
		assert.ok(shown[0].includes(job.note), shown[0])
	}
})

async function exchangeEnv(t, {kind = 'local', link = false, gated = true, place, name} = {}) {
	const root = await tempDir(t)
	const data = join(root, 'data')
	const scratch = join(root, 'scratch')
	const pool = join(root, 'pool')
	await mkdir(scratch)
	await mkdir(pool)
	const files = []
	const before = []
	const rows = []
	for (const [id, fill] of [['aaaaaaaa', 1], ['bbbbbbbb', 2], ['cccccccc', 3]]) {
		const dir = join(data, 'machines', 'vms', id)
		await mkdir(dir, {recursive: true})
		const file = join(dir, 'disk.qcow2')
		const real = link ? join(pool, `${id}.qcow2`) : file
		const body = Buffer.alloc(1000 * fill, fill)
		await writeFile(real, body)
		await chmod(real, 0o640)
		if (link) await symlink(real, file)
		files.push(real)
		before.push(body)
		rows.push(machine(id, [disk('disk0', file)], name ? {name} : {}))
	}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: rows}))
	const channel = fakeChannel()
	const g = await ledgerGate(t, {scratch: kind !== 'plain', exchange: true})
	const chosen = place ?? (kind === 'local' ? {kind: 'server', path: scratch} : kind === 'joined' ? joined : {kind: 'none'})
	const machines = createMachines({
		dataDir: data,
		run: async () => '',
		kvmDevice: join(root, 'no-kvm'),
		resourceScratch: () => (chosen === 'local' ? {kind: 'server', path: scratch} : chosen),
		connector: vmConnector(channel, {}),
		resourceGate: gated ? g.gate : null,
	})
	await machines.ready
	const holdRoot = kind === 'local' ? join(scratch, 'modc-scratch') : join(data, 'machines', 'move')
	const held = join(holdRoot, 'exchange-aaaaaaaa-bbbbbbbb')
	const left = async () => (kind === 'joined' ? heldOn(channel) : (await readdir(held).catch(() => [])).sort())
	const now = () => files.slice(0, 2).map((file) => readFileSync(file))
	const exchange = (firstId = 'aaaaaaaa', secondId = 'bbbbbbbb') => machines.procedures['machines.exchange'].run({firstId, secondId})
	return {files, before: before.slice(0, 2), after: [before[1], before[0]], data, scratch, channel, g, held, holdRoot, left, now, exchange}
}

const KINDS = ['local', 'joined', 'plain']

async function plant(env, kind, folder = 'exchange-aaaaaaaa-bbbbbbbb', name = 'aaaaaaaa-disk0.qcow2') {
	if (kind === 'joined') {
		env.channel.files.set(env.channel.scratchKey(HOLD, name), Buffer.from('earlier'))
		return () => String(env.channel.files.get(env.channel.scratchKey(HOLD, name)))
	}
	const file = join(env.holdRoot, folder, 'disk0-first.qcow2')
	await mkdir(dirname(file), {recursive: true, mode: 0o700})
	await writeFile(file, 'earlier')
	return () => readFileSync(file, 'utf8')
}

test('an exchange refuses to start over copies an earlier exchange left', async (t) => {
	for (const kind of KINDS) {
		const env = await exchangeEnv(t, {kind})
		const earlier = await plant(env, kind)
		for (const pair of [['aaaaaaaa', 'bbbbbbbb'], ['bbbbbbbb', 'aaaaaaaa'], ['cccccccc', 'aaaaaaaa']]) {
			await assert.rejects(env.exchange(...pair), {code: 'PRECONDITION_FAILED', message: /earlier exchange/})
		}
		assert.equal(earlier(), 'earlier')
		assertSameBytes(env.now(), env.before)
		assert.deepEqual(env.g.ids, [])
		if (kind === 'joined') continue
		await rm(env.held, {recursive: true})
		await plant(env, kind, 'exchange-dddddddd-eeeeeeee')
		assert.equal(await env.exchange('bbbbbbbb', 'cccccccc'), true)
	}
})

test('an exchange without scratch still sees copies left on scratch', async (t) => {
	const env = await exchangeEnv(t, {kind: 'plain', place: 'local'})
	const earlier = await plant({holdRoot: join(env.scratch, 'modc-scratch')}, 'local')
	await assert.rejects(env.exchange(), {code: 'PRECONDITION_FAILED', message: /earlier exchange/})
	assert.equal(earlier(), 'earlier')
	const far = await exchangeEnv(t, {kind: 'plain', place: joined})
	await plant(far, 'joined', '', 'bbbbbbbb-disk0.qcow2')
	await assert.rejects(far.exchange(), {code: 'PRECONDITION_FAILED', message: /earlier exchange/})
	const near = await exchangeEnv(t, {kind: 'joined'})
	await plant(near, 'plain')
	await assert.rejects(near.exchange(), {code: 'PRECONDITION_FAILED', message: /earlier exchange/})
})

test('an exchange that fails before touching an original cleans up', async (t) => {
	for (const kind of KINDS) {
		const env = await exchangeEnv(t, {kind})
		await t.test(kind, async (s) => {
			let count = 0
			watchFs(s, 'copyFile', () => {
				if (count++ === 1) throw new Error('copy failed')
			})
			const push = env.channel.pushBackup
			env.channel.pushBackup = async (...args) => {
				const row = await push(...args)
				if (count++ === 1) throw new Error('copy failed')
				return row
			}
			await assert.rejects(env.exchange(), /copy failed/)
		})
		assert.deepEqual(await env.left(), [], kind)
		if (kind !== 'joined') assert.equal(existsSync(env.held), false)
		assertSameBytes(env.now(), env.before)
		assert.equal(env.g.job().state, 'confirmed')
	}
})

test('a verified rollback removes the held copies and finishes', async (t) => {
	for (const kind of KINDS) {
		const env = await exchangeEnv(t, {kind, link: true})
		await t.test(kind, async (s) => {
			let count = 0
			watchFs(s, 'rename', (_from, to) => {
				if (env.files.includes(to) && count++ === 1) throw new Error('disk failed')
			})
			await assert.rejects(env.exchange(), /disk failed/)
		})
		assertSameBytes(env.now(), env.before)
		for (const file of env.files) assert.equal((await stat(file)).mode & 0o777, 0o640)
		assert.deepEqual(await env.left(), [], kind)
		assert.equal(env.g.job().state, 'confirmed')
		assert.equal(await env.exchange(), true)
		assertSameBytes(env.now(), env.after)
	}
})

test('a rollback that fails or does not verify keeps the held copies unresolved', async (t) => {
	for (const kind of KINDS) {
		for (const how of ['fails', 'spoils']) {
			const env = await exchangeEnv(t, {kind})
			await t.test(`${kind} ${how}`, async (s) => {
				let count = 0
				watchFs(s, 'rename', (from, to) => {
					if (!env.files.includes(to)) return
					const at = count++
					if (at === 1 || (at > 1 && how === 'fails')) throw new Error('disk failed')
					if (at > 1) writeFileSync(from, 'spoiled')
				})
				await assert.rejects(env.exchange(), /disk failed/)
			})
			assert.equal((await env.left()).length, 2, `${kind} ${how}`)
			const job = env.g.job()
			assert.equal(job.state, 'unresolved', `${kind} ${how}`)
			assert.ok(job.note.includes(kind === 'joined' ? '/mnt/scratch/modc-scratch' : env.held), job.note)
			await env.g.ledger.release(job.id)
			await assert.rejects(env.exchange(), {code: 'PRECONDITION_FAILED', message: /earlier exchange/})
		}
	}
})

test('a held copy that no longer verifies leaves the exchange unresolved', async (t) => {
	const env = await exchangeEnv(t, {kind: 'local'})
	let count = 0
	watchFs(t, 'rename', (_from, to) => {
		if (env.files.includes(to) && count++ === 0) {
			writeFileSync(join(env.held, 'disk0-first.qcow2'), 'spoiled')
			throw new Error('disk failed')
		}
	})
	await assert.rejects(env.exchange(), /disk failed/)
	assertSameBytes(await readFile(env.files[1]), env.before[1])
	assert.equal(readdirSync(env.held).length, 2)
	assert.equal(env.g.job().state, 'unresolved')
})

test('an exchange without scratch replaces live disks by rename and keeps mode and links', async (t) => {
	for (const gated of [true, false]) {
		const env = await exchangeEnv(t, {kind: 'plain', link: true, gated})
		const writes = []
		await t.test(gated ? 'gated' : 'ungated', async (s) => {
			watchFs(s, 'rename', (from, to) => {
				if (env.files.includes(to)) writes.push({from, to})
			})
			watchFs(s, 'copyFile', (_from, to) => assert.equal(String(to).startsWith(env.held), true, String(to)))
			assert.equal(await env.exchange(), true)
		})
		assert.deepEqual(writes.map((row) => row.to).sort(), env.files.slice(0, 2).sort())
		for (const {from, to} of writes) assert.equal(dirname(from), dirname(to))
		assertSameBytes(env.now(), env.after)
		for (const file of env.files) assert.equal((await stat(file)).mode & 0o777, 0o640)
		assert.equal((await lstat(join(env.data, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'))).isSymbolicLink(), true)
		assert.equal(existsSync(env.held), false)
	}
})

test('an exchange without scratch clears every target before writing or restoring', async (t) => {
	const env = await exchangeEnv(t, {kind: 'plain'})
	const present = () => env.files.slice(0, 2).map((file) => existsSync(file))
	const seen = []
	const log = []
	await watchSyncs(t, (path) => void log.push(`sync ${path}`))
	watchFs(t, 'rm', (path) => void log.push(`rm ${path}`))
	watchFs(t, 'rename', (from, to) => {
		if (!env.files.includes(to)) return
		seen.push(present())
		if (seen.length === 2) writeFileSync(from, 'spoiled')
	})
	await assert.rejects(env.exchange(), /final copy did not verify/)
	assert.deepEqual(seen[0], [false, false])
	assert.deepEqual(seen[2], [false, false])
	assertSameBytes(env.now(), env.before)
	const removed = log.indexOf(`rm ${env.files[0]}`)
	for (const path of [join(env.held, 'disk0-first.qcow2'), join(env.held, 'disk0-second.qcow2'), env.held]) assert.ok(log.slice(0, removed).includes(`sync ${path}`), path)
})

const pooled = (free, same = false) => {
	const reading = (pool) => ({capacity: 100_000, free: free[pool], pool})
	return {revision: 1, machines: {
		server: {id: 'server', state: 'current', resources: {disk: reading('m')}, pools: {'/m': reading('m'), '/1': reading('p'), '/2': reading(same ? 'p' : 'q')}},
		scratch: {id: 'scratch', state: 'current', resources: {disk: reading('m')}},
	}}
}
const plainSwap = (extra = {}) => likeKindClaims({guestBytes: 900, firstBytes: 300, secondBytes: 900, scratch: false, free: {server: Infinity}, firstAt: '/1', secondAt: '/2', copyAt: '/m', ...extra})
const verdictIn = (built, facts) => evaluate(built, facts, {promises: [], jobs: []}, buffers).verdict

test('an exchange without scratch claims the growth on each disk’s pool', () => {
	const built = plainSwap()
	assert.equal(verdictIn(built, pooled({m: 2000, p: 500, q: 10})), 'reject')
	assert.equal(verdictIn(built, pooled({m: 2000, p: 700, q: 10})), 'approve')
	assert.equal(verdictIn(built, pooled({m: 1300, p: 10, q: 10}, true)), 'approve')
	assert.equal(verdictIn(built, pooled({m: 1000, p: 5000, q: 5000})), 'reject')
	const swapped = plainSwap({firstBytes: 900, secondBytes: 300})
	assert.equal(verdictIn(swapped, pooled({m: 2000, p: 10, q: 500})), 'reject')
	assert.equal(verdictIn(swapped, pooled({m: 2000, p: 10, q: 700})), 'approve')
	const spread = plainSwap({firstBytes: 400, secondBytes: 1000, swaps: [
		{firstAt: '/1', secondAt: '/1', firstBytes: 100, secondBytes: 100},
		{firstAt: '/1', secondAt: '/2', firstBytes: 300, secondBytes: 900},
	]})
	assert.equal(verdictIn(spread, pooled({m: 2000, p: 500, q: 10})), 'reject')
	assert.equal(verdictIn(spread, pooled({m: 2000, p: 700, q: 10})), 'approve')
	const both = {steps: [...built.steps, ...likeKindClaims({guestBytes: 900, firstAt: '/1', secondAt: '/2'}).steps]}
	assert.equal(sharesScratchPool(pooled({m: 2000, p: 700, q: 10}), both), true)
	const apart = pooled({m: 2000, p: 700, q: 10})
	apart.machines.scratch.resources.disk.pool = 'z'
	assert.equal(sharesScratchPool(apart, both), false)
})

test('notes keep their location when names are long', async (t) => {
	const name = 'n'.repeat(400)
	const env = await exchangeEnv(t, {name})
	watchFs(t, 'rename', (_from, to) => {
		if (env.files.includes(to)) throw new Error('disk failed')
	})
	await assert.rejects(env.exchange(), /disk failed/)
	assert.ok(env.g.job().note.includes(env.held), env.g.job().note)
	const vm = await moveEnv(t, {local: true, name})
	vm.failRemoval()
	await assert.rejects(vm.move(DEST))
	assert.ok(vm.g.job().note.includes(await vm.stage()), vm.g.job().note)
})

test('an exchange flushes the folder holding modc-scratch before removing originals', async (t) => {
	const env = await exchangeEnv(t)
	const log = []
	await t.test('order', async (s) => {
		await watchSyncs(s, (path) => void log.push(`sync ${path}`))
		watchFs(s, 'rm', (path) => void log.push(`rm ${path}`))
		await env.exchange()
	})
	const synced = log.indexOf(`sync ${env.scratch}`)
	assert.ok(synced >= 0 && synced < log.indexOf(`rm ${env.files[0]}`))
	for (const code of ['EIO', 'EINVAL']) {
		const next = await exchangeEnv(t)
		await t.test(code, async (s) => {
			await watchSyncs(s, (path) => {
				if (path === next.scratch) throw Object.assign(new Error(`sync failed: ${code}`), {code})
			})
			if (code === 'EIO') await assert.rejects(next.exchange(), /EIO/)
			else assert.equal(await next.exchange(), true)
		})
		assertSameBytes(next.now(), code === 'EIO' ? next.before : next.after)
		assert.deepEqual(await next.left(), [])
	}
})

const factsOf = (free) => ({revision: 1, machines: Object.fromEntries(Object.entries(free).map(([id, room]) => [id, {id, state: 'current', resources: {disk: {capacity: 100_000, free: room, pool: id}, memory: {capacity: 1000, free: 800}}}]))})

async function realResource(t, world) {
	const ledger = await ledgerIn(t)
	const checks = []
	const commit = createCommit({ledger, facts: async (steps) => (checks.push(steps), factsOf(world)), buffers})
	const judge = (proposal, snap) => evaluate(proposal, factsOf(world), snap ?? ledger.unfinished(), buffers)
	const gate = createGate({facts: {scan: async () => {}, scanAll: async () => factsOf(world), snapshot: () => factsOf(world)}, ledger, commit, evaluateOnly: judge})
	return {ledger, commit, gate, checks, evaluate: async (proposal) => judge(proposal), scratch: {get: () => ({kind: 'server', path: '/scratch'})}}
}

test('finishStep advances past several steps with one check', async (t) => {
	const world = {a: 5000, b: 3000}
	const resource = await realResource(t, world)
	const steps = [...moveClaims({guestBytes: 1000, sourceId: 'a', destId: 'b'}).steps, ...moveClaims({guestBytes: 1000, sourceId: 'b', destId: 'a'}).steps]
	const {jobId} = await resource.commit({steps})
	world.b = 1100
	resource.checks.length = 0
	assert.deepEqual(await resource.commit.finishStep(jobId, 3), {verdict: 'approve', jobId, done: false})
	assert.equal(resource.checks.length, 1)
	assert.deepEqual(resource.checks[0].map((step) => step.operation), steps.slice(3).map((step) => step.operation))
	assert.equal(resource.ledger.job(jobId).stepIndex, 3)
	assert.deepEqual(resource.ledger.snapshot().promises.map((row) => [row.machineId, row.amount]), [['b', 1000]])
	assert.equal((await resource.commit.finishStep(jobId, 3)).done, true)
	assert.equal(resource.ledger.job(jobId).state, 'confirmed')
})

test('a move sequence checks once between moves', async (t) => {
	const world = {a: 5000, b: 1500, c: 5000}
	const resource = await realResource(t, world)
	const seen = []
	const machines = {
		movePlan: async ({id, from, hostId}) => ({kind: 'machine', id, hostId, mode: 'offline', plainSteps: moveClaims({guestBytes: 1000, sourceId: from, destId: hostId}).steps, scratchSteps: []}),
		procedures: {'machines.move': {run: async (input) => {
			seen.push([input.id, resource.ledger.running().stepIndex])
			if (input.id === 'one') world.b = 500
		}}},
	}
	const plans = {one: {from: 'a', hostId: 'b'}, two: {from: 'c', hostId: 'a'}}
	const plan = machines.movePlan
	machines.movePlan = (input) => plan({...input, ...plans[input.id]})
	const sequence = createMoveSequence({machines, containers: {}, resource})
	assert.deepEqual(await sequence.run({moves: [{id: 'one'}, {id: 'two'}]}), {ok: true, moves: 2})
	assert.deepEqual(seen, [['one', 0], ['two', 3]])
	assert.equal(resource.checks.length, 2)
	assert.equal(resource.ledger.snapshot().jobs[0].state, 'confirmed')
})

test('a move sequence stops when the next move no longer fits', async (t) => {
	const world = {a: 5000, b: 5000}
	const resource = await realResource(t, world)
	const seen = []
	const machines = {
		movePlan: async ({id}) => ({kind: 'machine', id, hostId: 'b', mode: 'offline', plainSteps: moveClaims({guestBytes: 1000, sourceId: 'a', destId: 'b'}).steps, scratchSteps: []}),
		procedures: {'machines.move': {run: async (input) => {
			seen.push(input.id)
			world.b = 10
		}}},
	}
	await assert.rejects(createMoveSequence({machines, containers: {}, resource}).run({moves: [{id: 'one'}, {id: 'two'}]}), {code: 'PRECONDITION_FAILED'})
	assert.deepEqual(seen, ['one'])
})

async function sequenceOver(t, env, managers) {
	const resource = await realResource(t, {a: 500, b: 5000, scratch: 5000})
	const move = {guestBytes: 1000, sourceId: 'a', destId: 'b'}
	const sized = (manager) => ({...manager, movePlan: async (input) => ({...await manager.movePlan(input), plainSteps: moveClaims(move).steps, scratchSteps: moveWorkClaims({...move, scratch: env.place, needed: true}).steps})})
	return {resource, sequence: createMoveSequence({machines: sized(managers.machines ?? {}), containers: sized(managers.containers ?? {}), resource})}
}

test('scratch left in doubt inside a move sequence leaves the sequence unresolved', async (t) => {
	const vm = await moveEnv(t, {local: true})
	vm.failRemoval()
	const first = await sequenceOver(t, vm, {machines: vm.machines})
	await assert.rejects(first.sequence.run({moves: [vm.input()]}), /removal refused/)
	const [job] = first.resource.ledger.snapshot().jobs
	assert.equal(job.state, 'unresolved')
	assert.ok(job.note.includes(await vm.stage()), job.note)

	const ct = await containerEnv(t)
	ct.state.fail = 'delete'
	const second = await sequenceOver(t, ct, {containers: ct.containers})
	await assert.rejects(second.sequence.run({moves: [ct.input]}), /delete refused/)
	const [other] = second.resource.ledger.snapshot().jobs
	assert.equal(other.state, 'unresolved')
	assert.ok(other.note.includes('/mnt/scratch/modc-scratch'), other.note)

	const clean = await containerEnv(t)
	clean.state.fail = 'lxc-restore-backup'
	const third = await sequenceOver(t, clean, {containers: clean.containers})
	await assert.rejects(third.sequence.run({moves: [clean.input]}), /refused/)
	assert.equal(third.resource.ledger.snapshot().jobs[0].state, 'confirmed')
})

test('a move sequence logs a failure to mark its job unresolved', async (t) => {
	const vm = await moveEnv(t, {local: true})
	vm.failRemoval()
	const {resource, sequence} = await sequenceOver(t, vm, {machines: vm.machines})
	resource.gate.unresolve = async () => {
		throw new Error('ledger is full')
	}
	const logged = t.mock.method(console, 'error', () => {})
	await assert.rejects(sequence.run({moves: [vm.input()]}), /removal refused/)
	assert.ok(logged.mock.calls.some((call) => call.arguments.includes('ledger is full')))
})

async function createEnv(t, {local, kind = 'cloud', fail}) {
	const root = await tempDir(t)
	const dataDir = join(root, 'data')
	const scratch = join(root, 'scratch')
	const catalog = join(root, 'catalog.json')
	const body = randomBytes(2000)
	await mkdir(dataDir)
	await mkdir(scratch)
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind, ...(kind === 'iso' ? {install: 'manual'} : {}), url: `https://example.test/test.${kind === 'iso' ? 'iso' : 'qcow2'}`, sha256: sha256(body), sizeMb: 1, adminGroup: 'sudo'}]}))
	const g = await ledgerGate(t)
	const channel = fakeChannel({fail: (what) => {
		if (fail === 'pull' && what === 'pull') throw refused('pull refused')
	}})
	const call = channel.call
	channel.call = async (id, verb, args) => {
		const row = await call(id, verb, args)
		if (verb === fail) throw refused(`${verb} refused`)
		return row
	}
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		fetchImpl: async () => new Response(body, {status: 200, headers: {'content-length': String(body.length)}}),
		run: async (cmd, args = [], opts) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts?.input}).toString()
			const verb = cmd === 'virsh' && args[0] === '-c' ? args[2] : args[0]
			if (cmd === 'qemu-img' && (verb === 'convert' || verb === 'create')) await writeFile(verb === 'convert' ? args.at(-1) : args.at(-2), 'made')
			if (verb === fail) throw refused(`${verb} refused`)
			return ''
		},
		kvmDevice: join(root, 'kvm'),
		catalogTtlMs: 0,
		resourceScratch: () => (local ? {kind: 'server', path: scratch} : joined),
		connector: vmConnector(channel, {}),
		resourceGate: g.gate,
	})
	await machines.ready
	const {id} = await machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 20, username: 'chris', password: 'hunter2', connector: false})
	await until(() => g.finished)
	const row = JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')).machines.find((m) => m.id === id)
	return {row, left: local ? await readdir(join(scratch, 'modc-scratch')) : heldOn(channel)}
}

test('a failed create on this server clears its scratch files', async (t) => {
	const cases = [
		{local: true, fail: 'convert'},
		{local: true, fail: 'resize'},
		{local: true, fail: 'define'},
		{local: true, kind: 'iso', fail: 'create'},
		{local: true, kind: 'iso', fail: 'define'},
		{local: false, fail: 'scratch-convert'},
		{local: false, fail: 'pull'},
		{local: false, kind: 'iso', fail: 'create'},
		{local: false, kind: 'iso', fail: 'define'},
	]
	for (const one of cases) {
		const made = await createEnv(t, one)
		assert.match(String(made.row.errorMessage), /refused/, JSON.stringify(one))
		assert.deepEqual(made.left, [], JSON.stringify(one))
	}
})
