import {RpcError} from '../rpc.mjs'
import {withInternal} from './internal.mjs'
import {unresolveJob} from './scratch-files.mjs'
import {chooseSequence, recordedSequence} from './sequence.mjs'

export function createMoveSequence({machines, containers, resource}) {
	async function plansOf(input) {
		const moves = Array.isArray(input?.moves) ? input.moves : []
		if (!moves.length) throw new RpcError('BAD_REQUEST', 'Name at least one move.')
		const plans = []
		for (const move of moves) {
			if (move?.kind === 'container') plans.push(await containers.movePlan(move))
			else plans.push(await machines.movePlan(move))
		}
		return plans
	}

	async function chosenOf(input) {
		const plans = await plansOf(input)
		const held = resource.gate?.adoptable?.()
		const recorded = held ? recordedSequence({moves: plans, steps: held.steps}) : null
		if (recorded) return {plans, chosen: recorded}
		const place = resource.scratch.get()
		const chosen = await chooseSequence({
			moves: plans,
			scratchDefined: Boolean(place && place.kind && place.kind !== 'none'),
			preview: (proposal) => (held ? resource.gate.preview({...proposal, adopt: false}) : resource.gate?.repeated?.() ? resource.gate.preview(proposal) : resource.evaluate(proposal)),
			sharesPool: async (move) => (await resource.gate?.scratchSharesPool?.({steps: [...(move.plainSteps ?? []), ...move.scratchSteps]})) === true,
		})
		return {plans, chosen: held ? {...chosen, proposal: {...chosen.proposal, adopt: false}} : chosen}
	}

	async function preview(input = {}) {
		const {chosen} = await chosenOf(input)
		return {...chosen.verdict, steps: chosen.proposal.steps, flags: chosen.flags}
	}

	async function run(input = {}, ctx) {
		const {plans, chosen} = await chosenOf(input)
		if (chosen.verdict.verdict === 'reject') throw new RpcError('PRECONDITION_FAILED', chosen.verdict.reasons.join(' '))
		const jobId = await resource.gate.hold(chosen.proposal)
		const done = []
		let doubt = null
		const unresolveMove = (note) => {
			doubt = note
		}
		try {
			for (let index = 0; index < plans.length; index++) {
				const plan = plans[index]
				const stepCount = (chosen.flags[index] ? plan.scratchSteps : plan.plainSteps).length
				const waitCtx = {auth: ctx?.auth}
				const internal = {resourceResume: true, resourceSequence: true, useScratch: chosen.flags[index], unresolveMove}
				if (chosen.flags[index] && plan.kind !== 'container') internal.directMove = !plan.scratchSteps.some((step) => step.operation === 'guest.move.copy')
				if (plan.kind === 'container') {
					await containers.procedures['containers.move'].run(withInternal({
						name: plan.name,
						hostId: plan.hostId,
						toHostId: plan.toHostId,
						mode: plan.mode,
					}, internal), waitCtx)
				} else {
					await machines.procedures['machines.move'].run(withInternal({
						id: plan.id,
						hostId: plan.hostId,
						mode: plan.mode,
					}, internal), waitCtx)
				}
				done.push(plan)
				if (doubt) throw new RpcError('PRECONDITION_FAILED', doubt)
				if (!stepCount) continue
				const advanced = await resource.commit.finishStep(jobId, stepCount)
				if (advanced && advanced.verdict && advanced.verdict !== 'approve' && advanced.done !== true) {
					throw new RpcError('PRECONDITION_FAILED', (advanced.reasons ?? ['The next move step no longer fits.']).join(' '))
				}
			}
			return {ok: true, moves: done.length}
		} finally {
			if (doubt) await unresolveJob(resource.gate, jobId, doubt)
			await resource.gate.finish(jobId).catch(() => {})
		}
	}

	return {preview, run}
}
