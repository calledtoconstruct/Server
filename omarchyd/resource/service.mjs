import {isAbsolute, join} from 'node:path'

import {createBuffers} from './buffers.mjs'
import {CLAIM_ROLES} from './claims.mjs'
import {createScratch} from './scratch.mjs'
import {mountedNasSpace, removeStaleSmbAuth, runScratchSmb, scratchGuestFor, serverScratchFolder, unmountNasScratch} from './scratch-files.mjs'
import {createCommit} from './commit.mjs'
import {evaluate, stepsOf} from './evaluate.mjs'
import {createFacts, readLocalFacts} from './facts.mjs'
import {createGate} from './gate.mjs'
import {createLedger} from './ledger.mjs'
import {recoverLedger} from './recover.mjs'
import {createRequests} from './requests.mjs'
import {RpcError} from '../rpc.mjs'

const FACTS_TIMEOUT = 8000
const LAST_GOOD_MS = 10 * 60_000
const METRICS_WAIT = 5000
const MAX_LOCATIONS = 16
const MAX_PATH = 4096
const UNKNOWN_ACTION = /unknown action|doesn[’']t know|doesn[’']t allow managing/i
const TIMED_OUT = /didn[’']t answer in time|timed out/i
const NOT_A_REFUSAL = /doesn[’']t allow|is offline|went offline|reconnected|was removed|Permissions updated/i
const SLOW = {slow: true, unread: true}

const messageOf = (error) => String(error?.message ?? error)
const timedOut = (error) => error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' || TIMED_OUT.test(messageOf(error))
const slowOf = (answer) => (Array.isArray(answer?.slow) ? answer.slow : [])

function diskFromMetrics(id, metrics) {
	const disks = Array.isArray(metrics?.disks) ? metrics.disks : []
	const root = disks.find((disk) => disk.mount === '/') ?? disks[0]
	if (!root || !(root.total > 0)) return null
	const free = Number.isFinite(root.free) ? root.free : root.total - (root.used || 0)
	return {capacity: root.total, free: Math.max(0, free), pool: `${id}:${root.mount || '/'}`}
}

function memoryFromMetrics(metrics) {
	const total = Number(metrics?.mem?.total)
	const used = Number(metrics?.mem?.used)
	if (!(total > 0) || !Number.isFinite(used)) return null
	return {capacity: total, free: Math.max(0, total - used)}
}

function sizes(value) {
	const capacity = value?.capacity
	const free = value?.free
	if (!Number.isFinite(capacity) || !Number.isFinite(free) || !(capacity > 0)) return null
	return {capacity, free: Math.min(capacity, Math.max(0, free))}
}

function freshDisk(id, value) {
	const disk = sizes(value)
	if (!disk) return null
	const pool = typeof value.pool === 'string' && value.pool ? value.pool.slice(0, 300) : '/'
	return {...disk, pool: `${id}:${pool}`}
}

function validLocation(machineId, at) {
	if (typeof at !== 'string' || !at || machineId === 'scratch') return false
	if (machineId !== 'server') return CLAIM_ROLES.includes(at)
	return at.length <= MAX_PATH && !at.includes('\0') && isAbsolute(at)
}

const rowsOf = (step) => [step?.claims, step?.releases].flatMap((rows) => (Array.isArray(rows) ? rows : []))

function checkLocations(proposal) {
	const seen = new Set()
	for (const step of stepsOf(proposal)) {
		for (const row of rowsOf(step)) {
			if (row?.at === undefined) continue
			if (row.resource !== 'disk' || !validLocation(step.machineId, row.at)) {
				throw new RpcError('BAD_REQUEST', 'A disk location must be an absolute path on this server, or vms, containers, or apps on a joined computer.')
			}
			seen.add(`${step.machineId}\0${row.at}`)
			if (seen.size > MAX_LOCATIONS) throw new RpcError('BAD_REQUEST', `One proposal can name up to ${MAX_LOCATIONS} disk locations.`)
		}
	}
	return proposal
}

function scopeOf(steps, held) {
	const scope = new Map()
	const add = (id, row) => {
		if (typeof id !== 'string' || !id) return
		if (!scope.has(id)) scope.set(id, new Set())
		if (row?.resource === 'disk' && validLocation(id, row.at)) scope.get(id).add(row.at)
	}
	const ahead = (held?.jobs ?? []).flatMap((job) => (job.steps ?? []).slice(job.state === 'queued' ? 0 : Number(job.stepIndex) || 0))
	for (const step of [...steps, ...ahead]) {
		add(step?.machineId)
		for (const row of rowsOf(step)) add(step.machineId, row)
	}
	for (const row of held?.promises ?? []) add(row?.machineId, row)
	return scope
}

const guestsOf = (steps) => steps.filter((step) => step?.machineId === 'scratch' && (step.guest === 'vms' || step.guest === 'containers')).map((step) => step.guest)

export async function createResourceService({dataDir, home, listAgents, callAgent = null, sessionMetrics = null, unmountNas = () => unmountNasScratch(), runSmb, nasMount = {}, readMounts, reconnectWaitMs, lastGoodMs = LAST_GOOD_MS, slowRetryMs, slowWaitMs}) {
	const buffers = createBuffers({file: join(dataDir, 'resource-buffers.json')})
	const scratch = createScratch({file: join(dataDir, 'resource-scratch.json'), secretsFile: join(dataDir, 'resource-scratch-secret.json'), unmountNas, checkJoined})
	const lastGood = new Map()
	const located = new Map()
	const ledger = createLedger({file: join(dataDir, 'resource-ledger.json')})
	await buffers.load()
	await scratch.load()
	await removeStaleSmbAuth(dataDir)

	const agentsNow = async () => ((listAgents ? await listAgents() : []) ?? []).filter((agent) => agent?.id)
	const readHere = (path, locations = []) => readLocalFacts(path, {locations, ...(readMounts ? {readMounts} : {})})

	async function freshFacts(id, args = {}) {
		if (!callAgent) return null
		let answer
		try {
			answer = await callAgent(id, 'resource-facts', args, FACTS_TIMEOUT)
		} catch (error) {
			if (UNKNOWN_ACTION.test(String(error?.message ?? error))) return null
			throw error
		}
		return answer && typeof answer === 'object' && 'disk' in answer ? answer : null
	}

	function remember(key, value) {
		if (value) lastGood.set(key, {value, at: Date.now()})
		else lastGood.delete(key)
		return value
	}

	function recall(key) {
		const kept = lastGood.get(key)
		return kept && Date.now() - kept.at < lastGoodMs ? kept.value : null
	}

	async function metricsOf(agent) {
		return sessionMetrics ? sessionMetrics(agent.id, METRICS_WAIT) : agent.metrics ?? {}
	}

	async function readJoined(id, locations = []) {
		const agent = (await agentsNow()).find((row) => row.id === id)
		if (!agent?.online) return null
		let fresh, late = false
		try {
			fresh = await freshFacts(id)
		} catch (error) {
			if (!timedOut(error)) throw error
			late = true
		}
		let disk, memory, roles = {}, slow = late
		if (fresh) {
			const waiting = slowOf(fresh)
			slow = waiting.length > 0
			disk = waiting.includes('disk') ? recall(`${id}\0disk`) : remember(`${id}\0disk`, freshDisk(id, fresh.disk))
			if (!disk && waiting.includes('disk')) disk = diskFromMetrics(id, await metricsOf(agent))
			memory = remember(`${id}\0memory`, sizes(fresh.memory))
			const given = fresh.roles && typeof fresh.roles === 'object' ? fresh.roles : {}
			located.set(id, CLAIM_ROLES.filter((role) => waiting.includes(role) || Object.hasOwn(given, role)))
			for (const role of CLAIM_ROLES) {
				const key = `${id}\0${role}`
				if (waiting.includes(role)) roles[role] = recall(key)
				else if (Object.hasOwn(given, role)) roles[role] = remember(key, freshDisk(id, given[role]))
				else remember(key, null)
			}
		} else {
			disk = late ? recall(`${id}\0disk`) : null
			if (disk) {
				memory = recall(`${id}\0memory`)
				for (const role of located.get(id) ?? []) roles[role] = recall(`${id}\0${role}`)
			} else {
				const metrics = await metricsOf(agent)
				if (!metrics) return late ? SLOW : null
				disk = diskFromMetrics(id, metrics)
				memory = memoryFromMetrics(metrics)
			}
		}
		const pools = {}
		for (const role of locations) {
			if (CLAIM_ROLES.includes(role)) pools[role] = Object.hasOwn(roles, role) ? roles[role] : disk
		}
		return {disk, memory, pools, ...(slow ? {slow: true} : {})}
	}

	async function checkJoined(place) {
		if (!callAgent) return
		const agent = (await agentsNow()).find((row) => row.id === place.computerId)
		if (!agent?.online) return
		let guest
		try {
			guest = scratchGuestFor(place, agent)
		} catch {
			return
		}
		try {
			await freshFacts(agent.id, {folder: place.path, guest})
		} catch (error) {
			if (timedOut(error) || NOT_A_REFUSAL.test(messageOf(error))) return
			throw new RpcError('BAD_REQUEST', messageOf(error))
		}
	}

	async function readJoinedScratch(place, guests) {
		const agent = (await agentsNow()).find((row) => row.id === place.computerId)
		if (!agent?.online) return null
		const guest = scratchGuestFor(place, agent, guests)
		const key = `${agent.id}\0folder\0${place.path}`
		const earlier = () => ({disk: recall(key), slow: true})
		let fresh
		try {
			fresh = await freshFacts(agent.id, {folder: place.path, guest})
		} catch (error) {
			if (timedOut(error)) return earlier()
			remember(key, null)
			throw error
		}
		if (slowOf(fresh).length) return earlier()
		if (fresh) return {disk: remember(key, freshDisk(agent.id, fresh.disk))}
		const metrics = await metricsOf(agent)
		return {disk: metrics ? diskFromMetrics(agent.id, metrics) : null}
	}

	async function readNas(place) {
		const password = scratch.secret()
		if (!password || !place.host || !place.share || !place.username) return null
		const pool = `nas:${place.host}/${place.share}`
		const mounted = await mountedNasSpace({place, ...nasMount})
		if (mounted) return {...mounted, pool}
		const stdout = await runScratchSmb({place, password, dataDir, command: 'ls', run: runSmb, timeout: 15000})
		const hit = stdout.match(/(\d+)\s+blocks of size (\d+)\.\s+(\d+)\s+blocks available/)
		if (!hit) return null
		const size = Number(hit[2])
		return {capacity: Number(hit[1]) * size, free: Number(hit[3]) * size, pool}
	}

	const facts = createFacts({
		readLocal: (locations) => readHere(dataDir || home, locations),
		listJoined: async () => (await agentsNow()).filter((agent) => agent.online).map((agent) => agent.id),
		readJoined,
		readScratch: async (guests = []) => {
			const place = scratch.get()
			let disk = null
			if (place.kind === 'joined') {
				const read = await readJoinedScratch(place, guests)
				return read?.disk || read?.slow ? {...read, memory: null} : null
			}
			if (place.kind === 'server') disk = (await readHere(await serverScratchFolder(place.path)))?.disk
			else if (place.kind === 'nas') disk = await readNas(place)
			return disk ? {disk, memory: null} : null
		},
	})
	const scanAll = facts.scanAll
	facts.scanAll = async () => {
		for (const agent of await agentsNow()) {
			if (agent.online) facts.markJoined(agent.id)
			else facts.markLeft(agent.id)
		}
		const scope = scopeOf([], ledger.unfinished())
		await scanAll(Object.fromEntries([...scope].map(([id, at]) => [id, [...at]])))
		if (scratch.get().kind === 'none') facts.forget('scratch')
		else await facts.scan('scratch')
		return facts.snapshot()
	}

	facts.scanFor = async (steps, held, scanned = new Map()) => {
		const scope = scopeOf(steps, held)
		if (scope.has('scratch')) scope.set('scratch', new Set(guestsOf(steps)))
		const agents = new Map((await agentsNow()).map((agent) => [agent.id, agent]))
		const known = facts.snapshot().machines
		for (const id of Object.keys(known)) {
			if (id !== 'server' && id !== 'scratch' && !agents.get(id)?.online) facts.markLeft(id)
		}
		if (scratch.get().kind === 'none') facts.forget('scratch')
		const work = []
		const view = {}
		for (const [id, at] of scope) {
			if (id === 'scratch') {
				if (scratch.get().kind === 'none') continue
			} else if (id !== 'server') {
				const agent = agents.get(id)
				if (!agent) continue
				if (!agent.online) {
					facts.markLeft(id)
					continue
				}
			}
			const before = scanned.get(id)
			if (before && [...at].every((one) => before.at.has(one))) continue
			const locations = new Set([...(before?.at ?? []), ...at])
			if (id !== 'server' && id !== 'scratch') facts.markJoined(id)
			work.push(facts.scan(id, [...locations]).then((row) => {
				scanned.set(id, {at: locations, row})
			}))
		}
		await Promise.all(work)
		for (const [id, {row}] of scanned) view[id] = row
		const snap = facts.snapshot()
		return {revision: snap.revision, machines: {...snap.machines, ...view}}
	}
	await recoverLedger({ledger, lookup: async () => ({found: false})})
	const requests = createRequests({ledger, facts, scratch, reconnectWaitMs, slowRetryMs, slowWaitMs})
	await requests.restore()
	for (const job of ledger.unfinished().jobs) {
		if (requests.has(job.id)) continue
		if (job.state === 'queued' || job.state === 'running' || job.state === 'committed') await ledger.release(job.id)
	}
	const commit = createCommit({
		ledger,
		facts: (steps, held) => facts.scanFor(steps, held),
		buffers: () => buffers.snapshot(),
	})
	const gate = createGate({
		facts,
		ledger,
		commit,
		evaluateOnly: (proposal, ledgerSnap, snap) => evaluate(proposal, snap ?? facts.snapshot(), ledgerSnap ?? ledger.unfinished(), buffers.snapshot()),
		requests,
	})
	requests.attach(gate)

	async function evaluateProposal(proposal) {
		const snap = await facts.scanFor(stepsOf(proposal), ledger.unfinished())
		return evaluate(proposal, snap, ledger.unfinished(), buffers.snapshot())
	}

	function jobView(job) {
		const steps = job.steps ?? []
		return {
			id: job.id,
			state: job.state,
			operation: steps[0]?.operation ?? null,
			machineId: job.machineId ?? steps[0]?.machineId ?? null,
			steps,
			stepIndex: Number(job.stepIndex) || 0,
			usesScratch: gate.usesScratch(job.id),
			...(job.manual ? {manual: true} : {}),
			...(job.note ? {note: job.note} : {}),
		}
	}

	function listJobs() {
		const {jobs} = ledger.snapshot()
		const done = (job) => job.state === 'confirmed' || job.state === 'released'
		return [...jobs.filter((job) => !done(job)), ...jobs.filter(done).reverse()].map(jobView)
	}

	async function releaseJob(input) {
		const jobId = input?.jobId
		if (typeof jobId !== 'string' || !jobId) throw new RpcError('BAD_REQUEST', 'Name the resource job to release.')
		return jobView(await gate.release(jobId))
	}

	function refuseHeldScratch() {
		const held = ledger.unfinished().jobs.some((job) => (job.state === 'running' || job.state === 'queued' || job.state === 'unresolved' || job.state === 'committed') && (job.steps ?? []).some((step) => step.machineId === 'scratch'))
		if (held) throw new RpcError('PRECONDITION_FAILED', 'Scratch stays until the job that holds the only copy finishes.')
	}

	return {
		buffers,
		scratch,
		facts,
		ledger,
		gate,
		requests: {serve: requests.serve, close: requests.close},
		evaluate: evaluateProposal,
		commit,
		procedures: {
			'resource.evaluate': {kind: 'query', run: (input) => evaluateProposal(checkLocations(input ?? {}))},
			'resource.commit': {kind: 'mutation', run: (input) => commit(checkLocations(input ?? {}), {manual: true})},
			'resource.jobs': {kind: 'query', run: listJobs},
			'resource.release': {kind: 'mutation', run: releaseJob},
			'resource.facts': {
				kind: 'query',
				run: async () => {
					await facts.scanAll()
					return facts.snapshot()
				},
			},
			'resource.buffers.get': {kind: 'query', run: () => buffers.get()},
			'resource.buffers.set': {kind: 'mutation', run: (input) => buffers.set(input ?? {})},
			'resource.scratch.get': {kind: 'query', run: () => scratch.get()},
			'resource.scratch.set': {kind: 'mutation', run: (input) => {
				refuseHeldScratch()
				return scratch.set(input ?? {})
			}},
			'resource.scratch.clear': {kind: 'mutation', run: () => {
				refuseHeldScratch()
				return scratch.clear()
			}},
		},
	}
}
