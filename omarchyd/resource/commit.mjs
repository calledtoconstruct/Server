import {evaluate, queueReason, stepsOf} from './evaluate.mjs'

export function createCommit({ledger, facts, buffers, start}) {
	let chain = Promise.resolve()
	function locked(fn) {
		const run = chain.then(fn, fn)
		chain = run.then(() => {}, () => {})
		return run
	}

	async function commit(proposal, options = {}) {
		return locked(() => commitNow(proposal, options))
	}

	async function commitNow(proposal, {onQueue, manual = false, resume = null, duplicate, admit, scanned = null} = {}) {
		const snap = scanned ?? (typeof facts === 'function' ? await facts(stepsOf(proposal), ledger.unfinished()) : facts)
		const buf = typeof buffers === 'function' ? await buffers() : buffers
		const verdict = evaluate(proposal, snap, ledger.unfinished(), buf)
		const existing = duplicate?.()
		admit?.(!existing && verdict.verdict === 'approve')
		if (existing) return {...verdict, verdict: 'queue', reasons: verdict.verdict === 'queue' ? verdict.reasons : [queueReason(ledger.unfinished())], jobId: existing}
		if (verdict.verdict === 'reject') return {...verdict, jobId: null}
		if (verdict.verdict === 'queue') {
			const job = await ledger.recordQueue(proposal, verdict.factsRevision, {manual, resume})
			onQueue?.(job.id)
			return {...verdict, jobId: job.id}
		}
		const job = await ledger.recordApprove(proposal, verdict.factsRevision, {manual, facts: snap})
		if (start) await start(job)
		return {...verdict, jobId: job.id}
	}

	async function finishStep(jobId, count = 1) {
		if (!Number.isInteger(count) || count < 1) throw new RangeError('finishStep needs a positive whole number of steps')
		const row = ledger.job(jobId)
		if (!row || row.state !== 'running') return null
		const nextIndex = (Number(row.stepIndex) || 0) + count
		if (nextIndex >= (row.steps?.length || 1)) {
			await ledger.confirm(jobId)
			return {verdict: 'approve', jobId, done: true}
		}
		const others = () => ({promises: ledger.unfinished().promises.filter((promise) => promise.jobId !== jobId), jobs: []})
		const snap = typeof facts === 'function' ? await facts(row.steps.slice(nextIndex), others()) : facts
		const buf = typeof buffers === 'function' ? await buffers() : buffers
		if (row.state !== 'running') return null
		const verdict = evaluate({steps: row.steps.slice(nextIndex)}, snap, others(), buf)
		if (verdict.verdict !== 'approve') return {...verdict, jobId, done: false}
		const job = await ledger.advanceStep(jobId, {facts: snap, count})
		if (start) await start(job)
		return {verdict: 'approve', jobId, done: false}
	}

	commit.locked = locked
	commit.now = commitNow
	commit.finishStep = finishStep
	return commit
}
