import {isAbsolute} from 'node:path'

const GB = 1024 ** 3
const MB = 1024 ** 2
const MAX_MOVE_PLACES = 12

export const CLAIM_ROLES = ['vms', 'containers', 'apps']

export function claimAt(machineId, role, serverDir) {
	if (!machineId || machineId === 'scratch') return ''
	if (machineId !== 'server') return CLAIM_ROLES.includes(role) ? role : ''
	return typeof serverDir === 'string' && isAbsolute(serverDir) ? serverDir : ''
}

function tagRows(rows, at) {
	return rows.map((row) => (row?.resource === 'disk' && !row.at ? {...row, at} : row))
}

function tagStep(step, at) {
	if (!step || step.machineId === 'scratch') return step
	return {...step, ...(Array.isArray(step.claims) ? {claims: tagRows(step.claims, at)} : {}), ...(Array.isArray(step.releases) ? {releases: tagRows(step.releases, at)} : {})}
}

export function tagClaims(built, at) {
	if (!at || !built || built.missing) return built
	return Array.isArray(built.steps) ? {...built, steps: built.steps.map((step) => tagStep(step, at))} : tagStep(built, at)
}

function disk(amount, at = '') {
	return {resource: 'disk', amount: Math.max(0, Math.ceil(Number(amount) || 0)), ...(at ? {at} : {})}
}

function memory(amount) {
	return {resource: 'memory', amount: Math.max(0, Math.ceil(Number(amount) || 0))}
}

export function vmCreateClaims({img, diskSizeGb, memoryGb, cached = false, kind = 'cloud', at = '', downloadAt = ''}) {
	const claims = []
	if (img && !cached) claims.push(disk((Number(img.sizeMb) || 0) * MB, downloadAt || at))
	if (img && !cached && !(Number(img.sizeMb) > 0)) return {missing: 'disk'}
	claims.push(disk((Number(diskSizeGb) || 0) * GB, at))
	claims.push(memory((Number(memoryGb) || 0) * GB))
	return {claims, kind}
}

export function containerCreateClaims({diskGiB, imageSize, cached = false, at = ''}) {
	if (!cached && !(Number(imageSize) > 0)) return {missing: 'disk'}
	const claims = [disk((Number(diskGiB) || 0) * GB, at)]
	if (!cached) claims.unshift(disk(imageSize, at))
	return {claims}
}

export function moveClaims({guestBytes, sourceId = 'server', destId = 'server', sourceAt = '', destAt = '', copyAt = ''}) {
	const size = Number(guestBytes) || 0
	if (!(size > 0)) return {missing: 'disk'}
	return {
		steps: [
			{operation: 'guest.move.copy', machineId: sourceId, claims: [disk(size, copyAt || sourceAt)], releases: []},
			{operation: 'guest.move.write', machineId: destId, claims: [disk(size, destAt)], releases: []},
			{operation: 'guest.move.clear', machineId: sourceId, claims: [], releases: [disk(size, sourceAt)]},
		],
	}
}

export function appMoveClaims({appBytes, folders = [], sourceId = 'server', destId = 'server', sourceAt = '', destAt = '', copyAt = '', relayAt = '', stageAt = ''}) {
	const size = Number(appBytes) || 0
	if (!(size > 0)) return {missing: 'disk'}
	const step = (machineId, claims, releases = []) => ({operation: 'app.move', machineId, claims, releases})
	const copied = folders.filter((folder) => Number(folder?.bytes) > 0)
	const staging = Math.max(0, ...copied.map((folder) => Number(folder.bytes)))
	const written = new Map([[destAt, size]])
	for (const folder of copied) {
		const at = folder.at && (written.has(folder.at) || written.size < MAX_MOVE_PLACES) ? folder.at : destAt
		written.set(at, (written.get(at) ?? 0) + Number(folder.bytes))
	}
	const relayed = sourceId !== 'server' && destId !== 'server'
	const staged = staging > 0 && !(sourceId === 'server' && destId === 'server') ? [disk(staging, stageAt || destAt)] : []
	return {
		steps: [
			step(sourceId, [disk(size + staging, copyAt || sourceAt)]),
			...(relayed ? [step('server', [disk(size, relayAt)])] : []),
			step(destId, [...[...written].map(([at, amount]) => disk(amount, at)), ...staged]),
			step(sourceId, [], [disk(size, sourceAt)]),
		],
	}
}

export function backupClaims({usedBytes, running, at = ''}) {
	const used = Number(usedBytes) || 0
	if (!(used > 0)) return {missing: 'disk'}
	const claims = [disk(used, at)]
	if (running) claims.unshift(disk(used, at))
	return {claims}
}

export function restoreClaims({backupBytes, hostCopy, at = '', copyAt = ''}) {
	const size = Number(backupBytes) || 0
	if (!(size > 0)) return {missing: 'disk'}
	const claims = [disk(size, at)]
	if (hostCopy) claims.unshift(disk(size, copyAt || at))
	return {claims}
}

export function resizeClaims({currentGb, nextGb, at = ''}) {
	const add = (Number(nextGb) - Number(currentGb)) * GB
	if (!(add > 0)) return {claims: []}
	return {claims: [disk(add, at)]}
}

export function startClaims({memoryMb}) {
	return {claims: [memory((Number(memoryMb) || 0) * MB)]}
}

export function diskClaims({bytes, at = ''}) {
	if (!(Number(bytes) > 0)) return {missing: 'disk'}
	return {claims: [disk(bytes, at)]}
}

export function installClaims({imageBytes, at = ''}) {
	if (!(Number(imageBytes) > 0)) return {missing: 'disk'}
	return {claims: [disk(imageBytes, at)]}
}

function scratchReady(scratch, destPool) {
	return scratch && scratch.kind && scratch.kind !== 'none' && (!scratch.pool || !destPool || scratch.pool !== destPool)
}

export function createWorkClaims({img, diskSizeGb, memoryGb, cached = false, kind = 'cloud', scratch = {kind: 'none'}, destPool = '', machineId = 'server', needed = false, at = '', downloadAt = '', guest = ''}) {
	const built = vmCreateClaims({img, diskSizeGb, memoryGb, cached, kind, at, downloadAt})
	if (built.missing) return built
	if (!needed || !scratchReady(scratch, destPool)) {
		return {steps: [{operation: 'vm.create', machineId, claims: built.claims, releases: []}]}
	}
	const downloadAmount = Math.ceil((Number(img?.sizeMb) || 0) * MB)
	const downloadIndex = built.claims.findIndex((claim) => claim.resource === 'disk' && claim.amount === downloadAmount)
	const download = downloadIndex >= 0 ? [built.claims[downloadIndex]] : []
	const kept = kind === 'cloud' ? built.claims.filter((_, index) => index !== downloadIndex) : built.claims
	const imageBytes = download.length ? download[0].amount : Math.ceil((Number(img?.sizeMb) || 0) * MB)
	const scratchBytes = kind === 'cloud' ? imageBytes + (Number(diskSizeGb) || 0) * GB : imageBytes
	return {
		steps: [
			{operation: 'scratch.write', machineId: 'scratch', ...(guest ? {guest} : {}), claims: [disk(scratchBytes)], releases: []},
			{operation: 'vm.create', machineId, claims: kept, releases: []},
			{operation: 'scratch.clear', machineId: 'scratch', ...(guest ? {guest} : {}), claims: [], releases: [disk(scratchBytes)]},
		],
	}
}

export function moveWorkClaims({guestBytes, sourceId = 'server', destId = 'server', scratch = {kind: 'none'}, sourcePool = '', needed = false, copies = 1, sourceCopy = false, sourceAt = '', destAt = '', copyAt = '', guest = ''}) {
	const built = moveClaims({guestBytes, sourceId, destId, sourceAt, destAt, copyAt})
	if (built.missing) return built
	if (!needed || !scratchReady(scratch, sourcePool)) return built
	const size = Number(guestBytes) || 0
	const hold = size * Math.max(1, Math.ceil(Number(copies) || 1))
	const kind = guest ? {guest} : {}
	return {
		steps: [
			...(sourceCopy ? [built.steps[0]] : []),
			{operation: 'scratch.write', machineId: 'scratch', ...kind, claims: [disk(hold)], releases: []},
			{operation: 'guest.move.write', machineId: destId, claims: [disk(size, destAt)], releases: []},
			{operation: 'guest.move.clear', machineId: sourceId, claims: [], releases: [disk(size, sourceAt)]},
			{operation: 'scratch.clear', machineId: 'scratch', ...kind, claims: [], releases: [disk(hold)]},
		],
	}
}

function swapSteps(host, swaps) {
	const cleared = new Map()
	const written = new Map()
	const add = (rows, at, amount) => rows.set(at, (rows.get(at) ?? 0) + Math.max(0, Number(amount) || 0))
	for (const swap of swaps) {
		add(cleared, swap.firstAt, swap.firstFreed ?? swap.firstBytes)
		add(cleared, swap.secondAt, swap.secondFreed ?? swap.secondBytes)
		add(written, swap.firstAt, swap.secondBytes)
		add(written, swap.secondAt, swap.firstBytes)
	}
	const rows = (amounts) => [...amounts].filter(([, amount]) => amount > 0).map(([at, amount]) => disk(amount, at))
	return [
		{operation: 'guest.clear', machineId: host, claims: [], releases: rows(cleared)},
		{operation: 'guest.move.write', machineId: host, claims: rows(written), releases: []},
	]
}

export function likeKindClaims({guestBytes, firstBytes, secondBytes, scratchBytes, firstHost = 'server', secondHost = 'server', scratch = true, pools = {}, free = {}, firstAt = '', secondAt = '', copyAt = '', swaps = null, guest = ''}) {
	const size = Number(guestBytes) || 0
	const first = Number(firstBytes) > 0 ? Number(firstBytes) : size
	const second = Number(secondBytes) > 0 ? Number(secondBytes) : size
	const hold = Number(scratchBytes) > 0 ? Number(scratchBytes) : first + second
	if (!(size > 0)) return {missing: 'disk'}
	if (scratch && pools.scratch && pools[firstHost] && pools.scratch === pools[firstHost]) {
		return {refused: true, reason: 'Scratch is on the same pool as the machine being cleared.'}
	}
	const bothFit = firstHost === secondHost
		? (Number(free[firstHost]) || 0) >= first + second
		: (Number(free[firstHost]) || 0) >= second && (Number(free[secondHost]) || 0) >= first
	if (!scratch || bothFit) {
		if (!bothFit) {
			return {refused: true, reason: 'Both machines need the working space when no scratch place is chosen.'}
		}
		const placed = (swaps ?? [{firstAt, secondAt, firstBytes: first, secondBytes: second}]).filter((swap) => swap.firstAt && swap.secondAt)
		const apart = firstHost === secondHost && copyAt && placed.some((swap) => swap.firstAt !== swap.secondAt)
		const spots = new Set(placed.flatMap((swap) => [swap.firstAt, swap.secondAt]))
		const moved = !apart ? [] : swapSteps(firstHost, spots.size > MAX_MOVE_PLACES ? [{firstAt, secondAt, firstBytes: first, secondBytes: second}] : placed)
		return {
			steps: [
				{operation: 'guest.move.copy', machineId: firstHost, claims: [disk(firstHost === secondHost ? first : second, copyAt || firstAt)], releases: []},
				{operation: 'guest.move.write', machineId: secondHost, claims: [disk(firstHost === secondHost ? second : first, copyAt || secondAt)], releases: []},
				...moved,
			],
		}
	}
	return {
		steps: [
			{operation: 'scratch.write', machineId: 'scratch', ...(guest ? {guest} : {}), claims: [disk(hold)], releases: []},
			{operation: 'guest.clear', machineId: firstHost, claims: [], releases: [disk(first, firstAt)]},
			{operation: 'guest.clear', machineId: secondHost, claims: [], releases: [disk(second, secondAt)]},
			{operation: 'guest.move', machineId: firstHost, claims: [disk(second, firstAt)], releases: []},
			{operation: 'scratch.restore', machineId: secondHost, claims: [disk(first, secondAt)], releases: []},
			{operation: 'scratch.clear', machineId: 'scratch', ...(guest ? {guest} : {}), claims: [], releases: [disk(hold)]},
		],
	}
}
