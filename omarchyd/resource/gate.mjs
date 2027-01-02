import {RpcError} from '../rpc.mjs'
import {holdsQueue, queueReason, sharesScratchPool, stepsOf} from './evaluate.mjs'

function operationOf(proposal) {
	const steps = proposal?.steps ?? [proposal]
	return steps.find((step) => step && step.machineId !== 'scratch' && !String(step.operation ?? '').startsWith('scratch.'))?.operation
}

export function createGate({facts, ledger, commit, evaluateOnly, requests = null}) {
	const waiters = new Map()

	function proposalOf(input) {
		if (input.missing) {
			throw new RpcError('PRECONDITION_FAILED', `${input.missing} size is missing`)
		}
		if (input.steps) return {steps: input.steps.map((step) => ({machineId: input.machineId, releases: [], claims: [], ...step}))}
		return {
			operation: input.operation,
			machineId: input.machineId,
			claims: input.claims ?? [],
			releases: input.releases ?? [],
		}
	}

	async function scanProposal(input, check = {}) {
		const proposal = proposalOf(input)
		check.scanned ??= new Map()
		if (facts.scanFor) check.snap = await facts.scanFor(stepsOf(proposal), check.ledgerSnap ?? ledger.unfinished(), check.scanned)
		else {
			const ids = [...new Set((proposal.steps ?? [proposal]).map((step) => step.machineId || input.machineId || 'server'))]
			for (const id of ids) await facts.scan(id)
			check.snap = facts.snapshot?.()
		}
		return proposal
	}

	function proposalUsesScratch(proposal) {
		return (proposal?.steps ?? [proposal]).some((step) => step?.machineId === 'scratch')
	}

	async function scratchSharesPool(input) {
		const check = {}
		const proposal = await scanProposal(input, check)
		return sharesScratchPool(check.snap, proposal)
	}

	function shortClaim(proposal, verdict, judge) {
		const hit = /step (\d+)\b.*: (\S+) is short$/.exec(verdict.reasons?.[0] ?? '')
		const steps = stepsOf(proposal)
		const index = hit ? Number(hit[1]) - 1 : -1
		const step = steps[index]
		if (!step) return null
		const claims = step.claims ?? []
		const end = claims.findIndex((_, i) => judge({steps: [...steps.slice(0, index), {...step, claims: claims.slice(0, i + 1)}]}).verdict === 'reject')
		return end < 0 ? null : {step, claim: claims[end]}
	}

	async function choose(input, ledgerSnap) {
		const check = {ledgerSnap}
		const judge = (proposal) => evaluateOnly(proposal, ledgerSnap, check.snap)
		const plainInput = {...input}
		delete plainInput.scratchProposal
		const plain = await scanProposal(plainInput, check)
		const first = judge(plain)
		if (!input?.scratchProposal) {
			return {proposal: plain, verdict: first, useScratch: proposalUsesScratch(plain), snap: check.snap}
		}
		const refused = {proposal: plain, verdict: first, useScratch: false, snap: check.snap}
		if (first.verdict !== 'reject') return refused
		const short = shortClaim(plain, first, judge)
		const scratch = await scanProposal(input.scratchProposal, check)
		if (sharesScratchPool(check.snap, plain, short)) return refused
		const second = judge(scratch)
		if (second.verdict !== 'reject') return {proposal: scratch, verdict: second, useScratch: true, snap: check.snap}
		return refused
	}

	function usesScratch(jobId) {
		const job = ledger.job(jobId)
		return proposalUsesScratch(job)
	}

	function advanceLedger() {
		const snap = ledger.unfinished()
		return {
			promises: snap.promises,
			jobs: snap.jobs.filter(holdsQueue),
		}
	}

	function sameOperation(job, input) {
		if (input.adopt === false) return false
		const wanted = operationOf(job)
		return [input, input.scratchProposal].some((offer) => offer && !offer.missing && operationOf(proposalOf(offer)) === wanted)
	}

	function adoptable() {
		const turn = requests?.pending()
		const job = turn ? ledger.job(turn.id) : null
		return job ? {id: job.id, steps: structuredClone(job.steps ?? []), usesScratch: proposalUsesScratch(job)} : null
	}

	const repeated = () => Boolean(requests?.repeated())

	async function preview(input) {
		const turn = requests?.pending()
		const job = turn ? ledger.job(turn.id) : null
		if (job && sameOperation(job, input)) {
			return {verdict: 'approve', reasons: [], factsRevision: facts.revision?.() ?? job.factsRevision, steps: structuredClone(job.steps ?? []), usesScratch: proposalUsesScratch(job)}
		}
		const existing = requests?.repeated()
		if (existing) {
			const row = ledger.job(existing)
			return {verdict: 'queue', reasons: [queueReason(ledger.unfinished())], factsRevision: facts.revision?.() ?? row.factsRevision, steps: structuredClone(row.steps ?? []), usesScratch: proposalUsesScratch(row)}
		}
		let others
		if (job) {
			const snap = ledger.unfinished()
			others = {promises: snap.promises.filter((row) => row.jobId !== job.id), jobs: snap.jobs.filter((row) => row.id !== job.id)}
		}
		const chosen = await choose(input, others)
		return {...chosen.verdict, steps: chosen.proposal.steps ?? [chosen.proposal], usesScratch: chosen.useScratch}
	}

	async function hold(input, {admit} = {}) {
		const replay = requests?.pending()
		if (!replay) return holdNow(input, admit)
		replay.pending = false
		const job = ledger.job(replay.id)
		if (job && sameOperation(job, input)) return job.id
		await ledger.release(replay.id, 'This request needed different resources when its turn came, so it was checked again.')
		try {
			return await holdNow(input, admit)
		} catch (error) {
			await drain()
			throw error
		}
	}

	async function holdNow(input, admit) {
		const request = requests?.current()
		let turn = null
		const onQueue = (jobId) => {
			turn = new Promise((resolve, reject) => {
				waiters.set(jobId, {resolve, reject})
			})
			turn.catch(() => {})
		}
		const options = () => ({...(request ? requests.queueing(request) : {onQueue}), admit})
		const result = facts.scanFor && commit.now
			? await commit.locked(async () => {
				const {proposal, snap} = await choose(input)
				return commit.now(proposal, {...options(), scanned: snap})
			})
			: await commit((await choose(input)).proposal, options())
		if (result.verdict === 'reject') throw new RpcError('PRECONDITION_FAILED', result.reasons.join(' '))
		if (result.verdict === 'queue') {
			if (request) throw requests.queued(result)
			if (!turn) onQueue(result.jobId)
			await turn
		}
		return result.jobId
	}

	async function finish(jobId) {
		if (!jobId) return
		await thenDrain(() => ledger.confirm(jobId), drain)
	}

	async function thenDrain(settle, next) {
		let failed = false
		try {
			return await settle()
		} catch (error) {
			failed = true
			throw error
		} finally {
			await (failed ? next().catch(() => {}) : next())
		}
	}

	async function unresolve(jobId, note) {
		if (!jobId) return null
		return ledger.markUnresolved(jobId, note)
	}

	function locked(fn) {
		return commit?.locked ? commit.locked(fn) : fn()
	}

	async function release(jobId) {
		return locked(async () => {
			const job = ledger.job(jobId)
			if (!job) throw new RpcError('NOT_FOUND', 'That resource job doesn’t exist.')
			const allowed = job.state === 'unresolved' || job.state === 'queued' || (job.state === 'running' && job.manual === true)
			if (!allowed) {
				throw new RpcError('PRECONDITION_FAILED', holdsQueue(job) ? 'That job is still running and can’t be released.' : 'That job has already finished.')
			}
			return thenDrain(async () => {
				try {
					return await ledger.release(jobId)
				} finally {
					requests?.forget(jobId)
					const waiter = waiters.get(jobId)
					if (waiter) {
						waiters.delete(jobId)
						waiter.reject(new RpcError('PRECONDITION_FAILED', 'The owner released this queued request.'))
					}
				}
			}, drainNow)
		})
	}

	async function drain() {
		return locked(drainNow)
	}

	async function drainNow() {
		while (!ledger.running()) {
			const next = ledger.nextQueued()
			if (!next) return
			const resumable = requests?.has(next.id) === true
			if (resumable && !requests.serving()) return
			let snap
			if (facts.scanFor) {
				const hosts = resumable ? (requests.hosts?.(next.id) ?? []).map((machineId) => ({machineId})) : []
				snap = await facts.scanFor([...(next.steps ?? []), ...hosts], advanceLedger())
			} else await facts.scanAll()
			if (resumable && requests.defers(next, snap)) return
			const verdict = evaluateOnly({steps: next.steps}, advanceLedger(), snap)
			if (verdict.verdict !== 'approve' && (next.steps ?? []).some((step) => snap?.machines?.[step?.machineId]?.slow) && requests?.waitsOut?.(next.id)) return
			const waiter = waiters.get(next.id)
			if (resumable && verdict.verdict !== 'approve') {
				requests.forget(next.id)
				await ledger.release(next.id, verdict.reasons.join(' '))
				continue
			}
			if (resumable) {
				await ledger.markRunning(next.id, {facts: snap ?? facts.snapshot?.()})
				requests.start(next.id)
				return
			}
			if (verdict.verdict !== 'approve') {
				await ledger.release(next.id)
				if (waiter) {
					waiters.delete(next.id)
					waiter.reject(new RpcError('PRECONDITION_FAILED', verdict.reasons.join(' ')))
				}
				continue
			}
			if (!waiter) {
				await ledger.release(next.id)
				continue
			}
			await ledger.markRunning(next.id, {facts: snap ?? facts.snapshot?.()})
			waiters.delete(next.id)
			waiter.resolve()
			return
		}
	}

	return {preview, hold, finish, unresolve, release, drain, usesScratch, adoptable, repeated, scratchSharesPool}
}
