const ACCEPT = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')
const MANIFEST_MAX = 4 * 1024 ** 2
const TOKEN_MAX = 64 * 1024
const MAX_REDIRECTS = 5
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/
const REF = /^([^/@]+)\/(.+?)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$/
const REPO = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/
const DOCKER_HUB = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io', 'registry.hub.docker.com'])

export function parseImageRef(image) {
	const text = String(image ?? '').trim()
	if (text.length > 512) return null
	const slash = text.indexOf('/')
	const first = slash > 0 ? text.slice(0, slash) : ''
	const named = /[.:]/.test(first) || first === 'localhost'
	const m = REF.exec(named ? text : `docker.io/${text}`)
	if (!m) return null
	const [, given, path, tag, digest] = m
	let host = given.toLowerCase()
	let repo = path
	if (DOCKER_HUB.has(host)) {
		host = 'registry-1.docker.io'
		if (!repo.includes('/')) repo = `library/${repo}`
	}
	if (!REPO.test(repo) || !/^[a-z0-9.-]+(?::\d{1,5})?$/.test(host)) return null
	try {
		registryUrl(`https://${host}/`)
	} catch {
		return null
	}
	return {host, repo, ref: digest ?? tag ?? 'latest'}
}

function registryUrl(raw, base) {
	const url = new URL(raw, base)
	if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Registries are read over https only')
	if (!HOST.test(url.hostname) || url.hostname.endsWith('.localhost')) throw new Error('That registry host is not allowed')
	return url
}

const drop = (res) => res.body?.cancel().catch(() => {})

async function readJson(res, max) {
	if (Number(res.headers.get('content-length')) > max) {
		await drop(res)
		throw new Error('The registry answer is too large')
	}
	const chunks = []
	let size = 0
	for await (const chunk of res.body ?? []) {
		size += chunk.byteLength
		if (size > max) throw new Error('The registry answer is too large')
		chunks.push(chunk)
	}
	const doc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
	if (!doc || typeof doc !== 'object') throw new Error('The registry answer is unreadable')
	return doc
}

async function get(fetchImpl, start, headers, signal) {
	let url = registryUrl(start)
	let sent = headers
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const res = await fetchImpl(url.href, {headers: sent, redirect: 'manual', signal})
		if (!REDIRECTS.has(res.status)) return res
		await drop(res)
		const location = res.headers.get('location')
		if (!location) break
		const next = registryUrl(location, url)
		if (next.origin !== url.origin) {
			const {authorization, ...rest} = sent
			sent = rest
		}
		url = next
	}
	throw new Error('The registry redirected too many times')
}

async function anonymousToken(fetchImpl, challenge, repo, signal) {
	const params = /^bearer\s+(.+)$/i.exec(String(challenge ?? '').trim())?.[1]
	if (!params) throw new Error('The registry needs a sign-in')
	const fields = Object.fromEntries([...params.matchAll(/([a-z_]+)="([^"]*)"/gi)].map((m) => [m[1].toLowerCase(), m[2]]))
	const url = registryUrl(fields.realm ?? '')
	if (fields.service) url.searchParams.set('service', fields.service)
	url.searchParams.set('scope', fields.scope || `repository:${repo}:pull`)
	const res = await get(fetchImpl, url.href, {accept: 'application/json'}, signal)
	if (!res.ok) {
		await drop(res)
		throw new Error(`The registry token service answered ${res.status}`)
	}
	const doc = await readJson(res, TOKEN_MAX)
	const token = doc.token || doc.access_token
	if (typeof token !== 'string' || !token) throw new Error('The registry gave no token')
	return token
}

export function registryManifests(image, {fetchImpl = fetch, signal} = {}) {
	const target = parseImageRef(image)
	if (!target) return null
	const {host, repo, ref} = target
	let token = ''
	return async (wanted = ref) => {
		const url = `https://${host}/v2/${repo}/manifests/${wanted}`
		const ask = () => get(fetchImpl, url, {accept: ACCEPT, ...(token ? {authorization: `Bearer ${token}`} : {})}, signal)
		let res = await ask()
		if (res.status === 401 && !token) {
			await drop(res)
			token = await anonymousToken(fetchImpl, res.headers.get('www-authenticate'), repo, signal)
			res = await ask()
		}
		if (!res.ok) {
			await drop(res)
			throw new Error(`The registry answered ${res.status}`)
		}
		return readJson(res, MANIFEST_MAX)
	}
}
