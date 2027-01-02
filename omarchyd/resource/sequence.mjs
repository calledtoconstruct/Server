export function recordedSequence({moves, steps}) {
	const fits = (want, at) => want?.length > 0 && want.every((step, index) => steps[at + index]?.operation === step.operation && steps[at + index]?.machineId === step.machineId)
	const flags = []
	let at = 0
	for (const move of moves) {
		const useScratch = fits(move.scratchSteps, at)
		const chosen = useScratch ? move.scratchSteps : move.plainSteps
		if (!fits(chosen, at)) return null
		flags.push(useScratch)
		at += chosen.length
	}
	if (at !== steps.length) return null
	return {proposal: {steps}, flags, verdict: {verdict: 'approve', reasons: []}}
}

export async function chooseSequence({moves, scratchDefined, preview, sharesPool = null}) {
	const flags = moves.map(() => false)
	const proposalOf = () => ({
		steps: moves.flatMap((move, index) => (flags[index] ? move.scratchSteps : move.plainSteps) ?? []),
	})
	let proposal = proposalOf()
	let verdict = await preview(proposal)
	if (!scratchDefined) return {proposal, flags, verdict}
	for (let attempt = 0; attempt < moves.length && verdict.verdict === 'reject'; attempt++) {
		const match = /step (\d+)/.exec((verdict.reasons ?? []).join(' '))
		const stepIndex = match ? Number(match[1]) - 1 : 0
		let cursor = 0
		let moveIndex = 0
		for (let i = 0; i < moves.length; i++) {
			const len = ((flags[i] ? moves[i].scratchSteps : moves[i].plainSteps) ?? []).length
			if (stepIndex < cursor + len) {
				moveIndex = i
				break
			}
			cursor += len
			moveIndex = i
		}
		if (flags[moveIndex] || !moves[moveIndex]?.scratchSteps?.length) break
		if (await sharesPool?.(moves[moveIndex])) break
		flags[moveIndex] = true
		proposal = proposalOf()
		verdict = await preview(proposal)
	}
	return {proposal, flags, verdict}
}
