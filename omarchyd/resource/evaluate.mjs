import {bufferFor} from './buffers.mjs'

function stepsOf(proposal) {
	if (Array.isArray(proposal?.steps) && proposal.steps.length) return proposal.steps
	return [proposal ?? {}]
}

function cloneFacts(facts) {
	return structuredClone(facts ?? {revision: 0, machines: {}})
}

function machineOf(facts, id) {
	return facts.machines?.[id] ?? null
}

function promised(ledger, machineId, resource) {
	return (ledger?.promises ?? [])
		.filter((row) => row.machineId === machineId && row.resource === resource)
		.reduce((sum, row) => sum + (Number(row.amount) || 0), 0)
}

function bufferAmount(buffers, resource, capacity) {
	return bufferFor(buffers?.[resource] ?? null, capacity)
}

function walk(steps, facts, ledger, buffers) {
	const reasons = []
	for (let index = 0; index < steps.length; index++) {
		const step = steps[index] ?? {}
		const machineId = step.machineId
		const machine = machineOf(facts, machineId)
		const label = step.operation ? `step ${index + 1} ${step.operation}` : `step ${index + 1}`
		if (!machine || machine.state === 'missing') {
			reasons.push(`${label}: facts are missing`)
			return {ok: false, reasons}
		}
		if (machine.state === 'suspect') {
			reasons.push(`${label}: facts are suspect`)
			return {ok: false, reasons}
		}
		for (const claim of step.claims ?? []) {
			const resource = claim.resource
			const reading = machine.resources?.[resource]
			if (!reading) {
				reasons.push(`${label}: ${resource} is missing`)
				return {ok: false, reasons}
			}
			const buffer = bufferAmount(buffers, resource, reading.capacity)
			const available = Math.max(0, Number(reading.free) - promised(ledger, machineId, resource) - buffer)
			const amount = Number(claim.amount) || 0
			if (amount > available) {
				reasons.push(`${label}: ${resource} is short`)
				return {ok: false, reasons}
			}
			reading.free -= amount
		}
		for (const release of step.releases ?? []) {
			const reading = machine.resources?.[release.resource]
			if (reading) reading.free += Number(release.amount) || 0
		}
	}
	return {ok: true, reasons: []}
}

export function holdsQueue(job) {
	return job.state === 'running' || job.state === 'committed' || job.state === 'unresolved'
}

function ahead(ledger) {
	return (ledger?.jobs ?? []).filter((job) => job.state === 'queued' || holdsQueue(job))
}

function proceeding(ledger) {
	return ahead(ledger).filter((job) => job.state !== 'unresolved')
}

function stuckPromises(ledger) {
	const stuck = new Set(ahead(ledger).filter((job) => job.state === 'unresolved').map((job) => job.id))
	return (ledger?.promises ?? []).filter((row) => stuck.has(row.jobId))
}

function unfinished(ledger) {
	const steps = []
	for (const job of proceeding(ledger)) {
		const list = job.steps ?? []
		const start = job.state === 'running' || job.state === 'committed' ? Number(job.stepIndex) || 0 : 0
		steps.push(...list.slice(start))
	}
	return steps
}

function interfering(steps, facts, ledger, buffers) {
	const now = walk(steps, cloneFacts(facts), ledger ?? {promises: []}, buffers)
	if (now.ok) return []
	const wanted = new Set()
	for (const step of steps) {
		for (const claim of step.claims ?? []) wanted.add(`${step.machineId}:${claim.resource}`)
	}
	const names = []
	for (const step of unfinished(ledger)) {
		const touches = [...(step.claims ?? []), ...(step.releases ?? [])].some((row) => wanted.has(`${step.machineId}:${row.resource}`))
		if (touches && step.operation && !names.includes(step.operation)) names.push(step.operation)
	}
	return names
}

function applyEndState(facts, ledger) {
	const next = cloneFacts(facts)
	for (const job of proceeding(ledger)) {
		const steps = job.steps ?? []
		const start = job.state === 'running' || job.state === 'committed' ? Number(job.stepIndex) || 0 : 0
		for (const step of steps.slice(start)) {
			const machine = machineOf(next, step.machineId)
			if (!machine) continue
			for (const claim of step.claims ?? []) {
				const reading = machine.resources?.[claim.resource]
				if (reading) reading.free -= Number(claim.amount) || 0
			}
			for (const release of step.releases ?? []) {
				const reading = machine.resources?.[release.resource]
				if (reading) reading.free += Number(release.amount) || 0
			}
		}
	}
	return next
}

export function queueReason(ledger) {
	return ahead(ledger).some((job) => job.state === 'unresolved')
		? 'An earlier job needs the owner’s attention. This request can proceed only after that job is released.'
		: 'This request can proceed only after the jobs ahead of it complete.'
}

export function evaluate(proposal, facts, ledger, buffers) {
	const revision = Number(facts?.revision) || 0
	if (proposal?.factsRevision != null && Number(proposal.factsRevision) < revision) {
		return {verdict: 'reject', reasons: ['facts revision is stale'], factsRevision: revision}
	}
	const steps = stepsOf(proposal)
	const waiting = ahead(ledger)
	if (waiting.length) {
		const future = applyEndState(facts, ledger)
		const end = walk(steps, future, {promises: stuckPromises(ledger)}, buffers)
		if (!end.ok) return {verdict: 'reject', reasons: end.reasons, factsRevision: revision}
		const reasons = [queueReason(ledger)]
		const blocked = interfering(steps, facts, ledger, buffers)
		if (blocked.length) reasons.push(`It interferes with ${blocked.join(', ')}.`)
		return {verdict: 'queue', reasons, factsRevision: revision}
	}
	const now = walk(steps, cloneFacts(facts), ledger ?? {promises: []}, buffers)
	if (!now.ok) return {verdict: 'reject', reasons: now.reasons, factsRevision: revision}
	return {verdict: 'approve', reasons: [], factsRevision: revision}
}
