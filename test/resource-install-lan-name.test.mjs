import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'

import {createApps} from '../omarchyd/apps.mjs'
import {createResourceService} from '../omarchyd/resource/service.mjs'
import {gitArgv} from './git-nosign.mjs'

const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'}).toString()
const lan = (appId) => ({appId, lanIdentity: true, lanName: 'racename'})

async function until(check) {
	const end = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > end) throw new Error('timed out')
		await wait(10)
	}
}

function latch() {
	let open
	const closed = new Promise((resolve) => {
		open = resolve
	})
	return {closed, open}
}

async function env(t) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'resource-lan-')))
	const store = join(root, 'store')
	const sock = join(root, 'podman.sock')
	const prev = process.env.DOCKER_HOST
	await writeFile(sock, '')
	process.env.DOCKER_HOST = `unix://${sock}`
	await mkdir(store)
	await mkdir(join(root, 'home'))
	await mkdir(join(root, 'resource'))
	await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
	for (const id of ['raceone', 'racetwo']) {
		await mkdir(join(store, id))
		await writeFile(join(store, id, 'omarchy-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nversion: "1"\n`)
		await writeFile(join(store, id, 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
	}
	git(store, 'init', '-q', '-b', 'main')
	git(store, 'add', '-A')
	git(store, 'commit', '-qm', 'store')
	const resource = await createResourceService({dataDir: join(root, 'resource'), home: root, unmountNas: async () => {}, listAgents: async () => []})
	const work = latch()
	const state = {before: null, after: null, wireless: false, holds: 0}
	const apps = createApps({
		dataDir: join(root, 'data'),
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [{url: `file://${store}`}],
		systemApps: null,
		healEveryMs: 0,
		firewall: {open: async () => {}, close: async () => {}, lowPorts: async () => {}},
		resourceGate: {
			...resource.gate,
			hold: async (...args) => {
				state.holds++
				await state.before?.()
				const job = await resource.gate.hold(...args)
				await state.after?.()
				return job
			},
		},
		run: async (cmd, args = [], opts = {}) => {
			if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString()
			if (cmd === 'ls') throw new Error('ls: cannot access wireless')
			if (cmd === 'iw') throw new Error('iw: not a wireless interface')
			if (cmd === 'ip') {
				if (args[0] === '-o') return 'default via 192.168.1.1 dev enp5s0\n'
				if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
				return `enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500${state.wireless ? ' wifi' : ''}\n`
			}
			if (cmd === 'docker-compose') {
				if (args[0] === 'version') return 'Docker Compose version v2.30.0'
				if (args.includes('up')) await work.closed
				return ''
			}
			if (cmd === 'podman') {
				if (args[0] === 'info') return '{}'
				if (args[0] === 'image' && args[1] === 'inspect') return '1048576\n'
				if (args[0] === 'inspect') return '4242\n'
			}
			return ''
		},
	})
	t.after(async () => {
		work.open()
		state.before = state.after = null
		await until(() => resource.ledger.unfinished().jobs.length === 0).catch(() => {})
		resource.requests.close()
		await apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	})
	await apps.ready
	const procedures = {...apps.procedures}
	await resource.requests.serve(procedures, (userId) => ({userId, role: 'owner'}))
	const internal = (input) => apps.procedures['apps.install'].run(input)
	const external = (input) => procedures['apps.install'].run(input, {req: {}, res: {}, auth: {userId: 'owner', role: 'owner'}})
	const together = () => {
		const both = latch()
		state.before = () => {
			if (state.holds >= 2) both.open()
			return both.closed
		}
	}
	const ahead = () => resource.gate.hold({operation: 'vm.create', machineId: 'server', claims: []})
	const jobs = () => resource.ledger.unfinished().jobs.map((job) => job.state)
	return {apps, resource, state, work, internal, external, together, ahead, jobs}
}

test('a LAN install that loses the race for a name is refused instead of queued', async (t) => {
	const e = await env(t)
	e.together()
	const results = await Promise.allSettled([e.external(lan('raceone')), e.external(lan('racetwo'))])
	assert.deepEqual(results.filter((r) => r.status === 'fulfilled').map((r) => r.value), [true])
	assert.match(String(results.find((r) => r.status === 'rejected').reason), /already used/)
	assert.deepEqual(e.jobs(), ['running'])
})

test('an admitted LAN install keeps its name until the app is recorded', async (t) => {
	const e = await env(t)
	const pause = latch()
	e.state.after = () => pause.closed
	const first = e.external(lan('raceone'))
	await until(() => e.jobs().length === 1)
	e.state.after = null
	await assert.rejects(e.external(lan('racetwo')), /already used/)
	pause.open()
	assert.equal(await first, true)
})

test('an admitted LAN install that then fails gives its name back', async (t) => {
	const e = await env(t)
	e.state.after = () => {
		e.state.wireless = true
	}
	await assert.rejects(e.external(lan('raceone')), /wired connection/)
	e.state.after = null
	e.state.wireless = false
	assert.deepEqual(e.jobs(), [])
	assert.equal(await e.external(lan('racetwo')), true)
})

test('a queued LAN install leaves its name free and is installed on its turn', async (t) => {
	const e = await env(t)
	const ahead = await e.ahead()
	const other = await e.external(lan('raceone'))
	assert.equal(other.queued, true)
	assert.equal((await e.external(lan('raceone'))).jobId, other.jobId)
	const next = await e.external(lan('racetwo'))
	assert.equal(next.queued, true)
	await e.resource.gate.release(other.jobId)
	await e.resource.gate.finish(ahead)
	await until(() => !e.apps.importState('racetwo').done)
	e.work.open()
	await until(() => e.resource.ledger.job(next.jobId).state === 'confirmed')
	assert.deepEqual(e.apps.importState('racetwo'), {done: true, error: null})
})

test('an internal LAN install leaves its name free while it waits', async (t) => {
	const e = await env(t)
	const ahead = await e.ahead()
	const first = e.internal(lan('raceone'))
	await until(() => e.jobs().includes('queued'))
	const other = await e.external(lan('racetwo'))
	assert.equal(other.queued, true)
	await e.resource.gate.release(other.jobId)
	await e.resource.gate.finish(ahead)
	assert.equal(await first, true)
	await assert.rejects(e.external(lan('racetwo')), /already used/)
})
