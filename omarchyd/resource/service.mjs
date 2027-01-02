import {stat} from 'node:fs/promises'
import {join} from 'node:path'

import {createBuffers} from './buffers.mjs'
import {createScratch} from './scratch.mjs'
import {removeStaleSmbAuth, runScratchSmb, unmountNasScratch} from './scratch-files.mjs'
import {createCommit} from './commit.mjs'
import {evaluate} from './evaluate.mjs'
import {createFacts, readLocalFacts} from './facts.mjs'
import {createGate} from './gate.mjs'
import {createLedger} from './ledger.mjs'
import {recoverLedger} from './recover.mjs'
import {createRequests} from './requests.mjs'
import {RpcError} from '../rpc.mjs'

function diskFromMetrics(metrics) {
	const disks = Array.isArray(metrics?.disks) ? metrics.disks : []
	const root = disks.find((disk) => disk.mount === '/') ?? disks[0]
	if (!root || !(root.total > 0)) return null
	return {capacity: root.total, free: Math.max(0, root.total - (root.used || 0))}
}

function memoryFromMetrics(metrics) {
	const total = Number(metrics?.mem?.total)
	const used = Number(metrics?.mem?.used)
	if (!(total > 0) || !Number.isFinite(used)) return null
	return {capacity: total, free: Math.max(0, total - used)}
}

export async function createResourceService({dataDir, home, listAgents, unmountNas = () => unmountNasScratch(), runSmb, reconnectWaitMs}) {
	const buffers = createBuffers({file: join(dataDir, 'resource-buffers.json')})
	const scratch = createScratch({file: join(dataDir, 'resource-scratch.json'), secretsFile: join(dataDir, 'resource-scratch-secret.json'), unmountNas})
	const ledger = createLedger({file: join(dataDir, 'resource-ledger.json')})
	await buffers.load()
	await scratch.load()
	await removeStaleSmbAuth(dataDir)
	const facts = createFacts({
		readLocal: () => readLocalFacts(dataDir || home),
		listJoined: async () => {
			const agents = listAgents ? await listAgents() : []
			return agents.filter((agent) => agent?.online && agent.id).map((agent) => agent.id)
		},
		readJoined: async (id) => {
			const agents = listAgents ? await listAgents() : []
			const agent = agents.find((row) => row.id === id)
			if (!agent?.online) return null
			return {disk: diskFromMetrics(agent.metrics), memory: memoryFromMetrics(agent.metrics)}
		},
		readScratch: async () => {
			const place = scratch.get()
			if (place.kind === 'server') {
				const raw = await readLocalFacts(place.path)
				if (!raw?.disk) return null
				const pool = await stat(place.path).then((row) => String(row.dev)).catch(() => '')
				return {disk: {...raw.disk, pool}, memory: null}
			}
			if (place.kind === 'joined') {
				const agents = listAgents ? await listAgents() : []
				const agent = agents.find((row) => row.id === place.computerId)
				const disk = agent?.online ? diskFromMetrics(agent.metrics) : null
				if (!disk) return null
				return {disk: {...disk, pool: `joined:${place.computerId}`}, memory: null}
			}
			if (place.kind === 'nas') {
				const password = scratch.secret()
				if (!password || !place.host || !place.share || !place.username) return null
				try {
					const stdout = await runScratchSmb({place, password, dataDir, command: 'du', run: runSmb, timeout: 15000})
					const hit = stdout.match(/(\d+)\s+blocks of size (\d+)\.\s+(\d+)\s+blocks available/)
					if (!hit) return null
					const size = Number(hit[2])
					return {disk: {capacity: Number(hit[1]) * size, free: Number(hit[3]) * size, pool: `nas:${place.host}/${place.share}`}, memory: null}
				} catch {
					return null
				}
			}
			return null
		},
	})
	const scanAll = facts.scanAll
	facts.scanAll = async () => {
		const agents = listAgents ? await listAgents() : []
		for (const agent of agents) {
			if (!agent?.id) continue
			if (agent.online) facts.markJoined(agent.id)
			else facts.markLeft(agent.id)
		}
		const snap = await scanAll()
		if (scratch.get().kind === 'none') facts.forget('scratch')
		else await facts.scan('scratch')
		return facts.snapshot()
	}
	await recoverLedger({ledger, lookup: async () => ({found: false})})
	const requests = createRequests({ledger, facts, scratch, reconnectWaitMs})
	await requests.restore()
	for (const job of ledger.unfinished().jobs) {
		if (requests.has(job.id)) continue
		if (job.state === 'queued' || job.state === 'running' || job.state === 'committed') await ledger.release(job.id)
	}
	const commit = createCommit({
		ledger,
		facts: async () => {
			await facts.scanAll()
			return facts.snapshot()
		},
		buffers: () => buffers.snapshot(),
	})
	const gate = createGate({
		facts,
		ledger,
		commit,
		evaluateOnly: (proposal, ledgerSnap) => evaluate(proposal, facts.snapshot(), ledgerSnap ?? ledger.unfinished(), buffers.snapshot()),
		requests,
	})
	requests.attach(gate)

	async function evaluateProposal(proposal) {
		await facts.scanAll()
		return evaluate(proposal, facts.snapshot(), ledger.unfinished(), buffers.snapshot())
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
			'resource.evaluate': {kind: 'query', run: (input) => evaluateProposal(input ?? {})},
			'resource.commit': {kind: 'mutation', run: (input) => commit(input ?? {}, {manual: true})},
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
