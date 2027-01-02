import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'

import {createApps} from '../omarchyd/apps.mjs'
import {parseImageRef, registryManifests} from '../omarchyd/registry-manifest.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {gitArgv} from './git-nosign.mjs'

const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'}).toString()
const digest = (c) => `sha256:${c.repeat(64)}`
const OCI = 'application/vnd.oci.image'
const DOCKER = 'application/vnd.docker.distribution'
const layers = (...sizes) => JSON.stringify({schemaVersion: 2, mediaType: `${OCI}.manifest.v1+json`, layers: sizes.map((size) => ({size}))})
const dockerLayers = (...sizes) => JSON.stringify({schemaVersion: 2, mediaType: `${DOCKER}.manifest.v2+json`, layers: sizes.map((size) => ({size}))})
const entry = (c, os, architecture, variant) => ({digest: digest(c), size: 900, platform: {os, architecture, ...(variant ? {variant} : {})}})
const index = (...manifests) => JSON.stringify({schemaVersion: 2, mediaType: `${OCI}.index.v1+json`, manifests})
const dockerIndex = (...manifests) => JSON.stringify({schemaVersion: 2, mediaType: `${DOCKER}.manifest.list.v2+json`, manifests})
const never = () => new Promise(() => {})
const realNow = Date.now

async function until(check) {
	const end = realNow() + 4000
	while (!check()) {
		if (realNow() > end) throw new Error('timed out')
		await wait(5)
	}
}

function onArch(t, arch) {
	const before = Object.getOwnPropertyDescriptor(process, 'arch')
	Object.defineProperty(process, 'arch', {...before, value: arch})
	t.after(() => Object.defineProperty(process, 'arch', before))
}

function refOf(url) {
	const {host, pathname} = new URL(url)
	const [, repo, ref] = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(pathname)
	const name = host === 'registry-1.docker.io' ? repo.replace(/^library\//, '') : `${host}/${repo}`
	return ref.startsWith('sha256:') ? `${name}@${ref}` : ref === 'latest' ? name : `${name}:${ref}`
}

function podmanManifest(body) {
	const doc = JSON.parse(body)
	if (doc.mediaType === `${DOCKER}.manifest.v2+json`) return JSON.stringify({schemaVersion: 2, mediaType: doc.mediaType, manifests: null})
	if (doc.layers) throw new Error(`Error: parsing manifest blob ${JSON.stringify(body)} as a "${doc.mediaType}": Treating single images as manifest lists is not implemented`)
	return body
}

async function env(t, specs, {manifests = {}, local = {}} = {}) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'resource-install-')))
	const store = join(root, 'store')
	const sock = join(root, 'podman.sock')
	const prev = process.env.DOCKER_HOST
	await writeFile(sock, '')
	process.env.DOCKER_HOST = `unix://${sock}`
	await mkdir(store)
	await mkdir(join(root, 'home'))
	await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
	const folders = {}
	for (const [id, spec] of Object.entries(specs)) {
		const yml = [`manifestVersion: 1`, `id: ${id}`, `name: ${id}`, `version: "1"`, ...(spec.installSize ? [`installSize: ${spec.installSize}`] : []), ...(spec.needs ? [`dependencies: [${spec.needs.join(', ')}]`] : [])].join('\n') + '\n'
		const services = spec.images?.length ? spec.images.map((image, i) => `  s${i}:\n    image: ${image}\n`).join('') : '  s0:\n    build: .\n'
		const compose = `services:\n${services}`
		await mkdir(join(store, id))
		await writeFile(join(store, id, 'omarchy-app.yml'), yml)
		await writeFile(join(store, id, 'docker-compose.yml'), compose)
		folders[id] = yml.length + compose.length
	}
	git(store, 'init', '-q', '-b', 'main')
	git(store, 'add', '-A')
	git(store, 'commit', '-qm', 'store')
	const seen = {lookups: [], timeouts: [], signals: [], previews: [], held: []}
	const state = {manifests, local}
	const apps = createApps({
		dataDir: join(root, 'data'),
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [{url: `file://${store}`}],
		healEveryMs: 0,
		firewall: {open: async () => {}, close: async () => {}, lowPorts: async () => {}},
		run: async (cmd, args = [], opts = {}) => {
			if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString()
			if (cmd === 'docker-compose') return args[0] === 'version' ? 'Docker Compose version v2.30.0' : ''
			if (cmd !== 'podman') return ''
			if (args[0] === 'info') return '{}'
			const ref = args.at(-1)
			if (args[0] === 'image' && args[1] === 'inspect') {
				seen.timeouts.push(opts.timeout)
				if (state.local[ref]) return `${state.local[ref]}\n`
				throw new Error('no such image')
			}
			if (args[0] === 'manifest' && args[1] === 'inspect') {
				const found = state.manifests[ref]
				if (!found) throw new Error('manifest unknown')
				return podmanManifest(typeof found === 'function' ? await found() : found)
			}
			return ''
		},
		registryFetch: async (url, {signal}) => {
			const ref = refOf(url)
			seen.lookups.push(ref)
			seen.signals.push(signal)
			const found = state.manifests[ref]
			if (!found) return new Response('{}', {status: 404})
			return new Response(typeof found === 'function' ? await found() : found)
		},
		resourceGate: {
			preview: async (proposal) => {
				seen.previews.push(proposal)
				return {verdict: 'approve', reasons: []}
			},
			hold: async (proposal) => {
				seen.held.push(proposal)
				throw new RpcError('PRECONDITION_FAILED', 'reached the gate')
			},
			finish: async () => {},
		},
	})
	t.after(async () => {
		await apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	})
	await apps.ready
	const review = (appId) => apps.procedures['apps.installReview'].run({appId})
	const size = async (appId) => {
		const answer = await review(appId)
		assert.deepEqual(answer.resource, {verdict: 'approve', reasons: []})
		return seen.previews.at(-1).claims[0].amount
	}
	return {apps, seen, state, folders, review, size}
}

function track(promise) {
	const out = {done: false, promise}
	promise.then(() => (out.done = true), () => (out.done = true))
	return out
}

const INDEX = index(entry('a', 'unknown', 'unknown'), entry('b', 'windows', 'amd64'), entry('c', 'linux', 'amd64'), entry('d', 'linux', 'arm64', 'v8'))

for (const [arch, want] of [['x64', 3000], ['arm64', 7000]]) {
	test(`a multi-arch image is sized from its linux manifest on ${arch}`, async (t) => {
		onArch(t, arch)
		const manifests = {}
		for (const [ref, repo, asked = ref] of [['ghcr.io/acme/app:1.2', 'ghcr.io/acme/app'], ['registry.example.com:5000/app', 'registry.example.com:5000/app'], [`app:1@${digest('e')}`, 'app', `app@${digest('e')}`]]) {
			Object.assign(manifests, {[asked]: INDEX, [`${repo}@${digest('a')}`]: layers(1), [`${repo}@${digest('b')}`]: layers(2), [`${repo}@${digest('c')}`]: layers(1000, 2000), [`${repo}@${digest('d')}`]: layers(7000)})
		}
		const e = await env(t, {one: {images: ['ghcr.io/acme/app:1.2']}, two: {images: ['registry.example.com:5000/app']}, three: {images: [`app:1@${digest('e')}`]}}, {manifests})
		for (const id of ['one', 'two', 'three']) assert.equal(await e.size(id), want, id)
	})
}

test('Docker v2 and OCI manifests are both sized', async (t) => {
	onArch(t, 'x64')
	const e = await env(t, {listed: {images: ['acme/img-one:1']}, flat: {images: ['acme/img-two:1']}, oci: {images: ['acme/img-three:1']}, flatoci: {images: ['acme/img-four:1']}}, {
		manifests: {
			'acme/img-one:1': dockerIndex({...entry('c', 'linux', 'amd64'), mediaType: `${DOCKER}.manifest.v2+json`}),
			[`acme/img-one@${digest('c')}`]: dockerLayers(4000, 500),
			'acme/img-two:1': dockerLayers(6000),
			'acme/img-three:1': INDEX,
			[`acme/img-three@${digest('c')}`]: layers(8000),
			'acme/img-four:1': layers(9000),
		},
	})
	assert.equal(await e.size('listed'), 4500)
	assert.equal(await e.size('flat'), 6000)
	assert.equal(await e.size('oci'), 8000)
	assert.equal(await e.size('flatoci'), 9000)
})

test('image references resolve to a registry, repository, and tag or digest', () => {
	const hub = 'registry-1.docker.io'
	assert.deepEqual(parseImageRef('alpine'), {host: hub, repo: 'library/alpine', ref: 'latest'})
	assert.deepEqual(parseImageRef('docker.io/jellyfin/jellyfin:10.9'), {host: hub, repo: 'jellyfin/jellyfin', ref: '10.9'})
	assert.deepEqual(parseImageRef(`ghcr.io/acme/app:1@${digest('a')}`), {host: 'ghcr.io', repo: 'acme/app', ref: digest('a')})
	assert.deepEqual(parseImageRef('registry.example.com:5000/team/app'), {host: 'registry.example.com:5000', repo: 'team/app', ref: 'latest'})
	for (const bad of ['', 'acme/app:${TAG}', 'localhost:5000/app', '127.0.0.1:5000/app', 'https://ghcr.io/acme/app', 'ghcr.io/../app', 'ghcr.io/app?x=1', 'user@ghcr.io/app']) assert.equal(parseImageRef(bad), null, bad)
})

function registry(answer) {
	const calls = []
	const fetchImpl = async (url, opts) => {
		calls.push({url: new URL(url), ...opts})
		return answer(new URL(url), opts.headers)
	}
	return {calls, fetchImpl}
}
const challenge = (realm) => new Response('', {status: 401, headers: {'www-authenticate': `Bearer realm="${realm}",service="registry.docker.io",scope="repository:library/alpine:pull"`}})

test('the registry client gets one anonymous token and reuses it', async () => {
	const signal = new AbortController().signal
	const r = registry((url, headers) => {
		if (url.host === 'auth.docker.io') return Response.json({token: 'anon'})
		return headers.authorization === 'Bearer anon' ? new Response(layers(10)) : challenge('https://auth.docker.io/token')
	})
	const manifest = registryManifests('alpine:3.14', {fetchImpl: r.fetchImpl, signal})
	assert.equal((await manifest()).layers[0].size, 10)
	await manifest(digest('a'))
	assert.deepEqual(r.calls.map((c) => c.url.host + c.url.pathname), ['registry-1.docker.io/v2/library/alpine/manifests/3.14', 'auth.docker.io/token', 'registry-1.docker.io/v2/library/alpine/manifests/3.14', `registry-1.docker.io/v2/library/alpine/manifests/${digest('a')}`])
	assert.equal(r.calls[1].url.searchParams.get('service'), 'registry.docker.io')
	assert.equal(r.calls[1].url.searchParams.get('scope'), 'repository:library/alpine:pull')
	assert.equal(r.calls[1].headers.authorization, undefined)
	for (const type of [`${OCI}.index.v1+json`, `${OCI}.manifest.v1+json`, `${DOCKER}.manifest.list.v2+json`, `${DOCKER}.manifest.v2+json`]) assert.ok(r.calls[0].headers.accept.includes(type))
	assert.ok(r.calls.every((c) => c.signal === signal && c.redirect === 'manual'))
})

test('the registry client stays on https and keeps its token on one host', async () => {
	const plain = registry(() => challenge('http://auth.docker.io/token'))
	await assert.rejects(registryManifests('alpine', plain)(), /https/)
	assert.equal(plain.calls.length, 1)
	const down = registry(() => new Response('', {status: 307, headers: {location: 'http://mirror.example.com/x'}}))
	await assert.rejects(registryManifests('alpine', down)(), /https/)
	assert.equal(down.calls.length, 1)
	const basic = registry(() => new Response('', {status: 401, headers: {'www-authenticate': 'Basic realm="x"'}}))
	await assert.rejects(registryManifests('alpine', basic)(), /sign-in/)
	const moved = registry((url, headers) => {
		if (url.pathname === '/token') return Response.json({access_token: 'anon'})
		if (url.host === 'mirror.example.com') return new Response(layers(20))
		return headers.authorization ? new Response('', {status: 307, headers: {location: 'https://mirror.example.com/m'}}) : challenge('https://auth.docker.io/token')
	})
	assert.equal((await registryManifests('alpine', moved)()).layers[0].size, 20)
	assert.equal(moved.calls.at(-1).headers.authorization, undefined)
	const loop = registry(() => new Response('', {status: 302, headers: {location: '/again'}}))
	await assert.rejects(registryManifests('alpine', loop)(), /too many/)
})

test('the registry client refuses oversized answers', async () => {
	const declared = registry(() => new Response('{}', {headers: {'content-length': String(5 * 1024 ** 2)}}))
	await assert.rejects(registryManifests('alpine', declared)(), /too large/)
	let sent = 0
	const endless = registry(() => new Response(new ReadableStream({
		pull(controller) {
			sent++
			controller.enqueue(new Uint8Array(1024 ** 2).fill(32))
		},
	})))
	await assert.rejects(registryManifests('alpine', endless)(), /too large/)
	assert.ok(sent < 10)
	const token = registry((url) => (url.host === 'auth.docker.io' ? Response.json({token: 'x'.repeat(70_000)}) : challenge('https://auth.docker.io/token')))
	await assert.rejects(registryManifests('alpine', token)(), /too large/)
})

test('an index without this architecture or with a bad digest is unknown', async (t) => {
	onArch(t, 'x64')
	const e = await env(t, {one: {images: ['acme/one'], installSize: 50_000}, two: {images: ['acme/two'], installSize: 60_000}}, {
		manifests: {'acme/one': index(entry('d', 'linux', 'arm64')), 'acme/two': index({digest: '--help', platform: {os: 'linux', architecture: 'amd64'}})},
	})
	assert.equal(await e.size('one'), 50_000)
	assert.equal(await e.size('two'), 60_000)
	assert.deepEqual(e.seen.lookups, ['acme/one', 'acme/two'])
})

test('images are looked up in parallel across the apps in a plan', async (t) => {
	let open
	const gate = new Promise((resolve) => (open = resolve))
	const slow = () => gate.then(() => layers(1000))
	const e = await env(t, {base: {images: ['acme/base']}, top: {images: ['acme/top', 'acme/side'], needs: ['base']}}, {manifests: {'acme/base': slow, 'acme/top': slow, 'acme/side': slow}})
	const pending = e.size('top')
	try {
		await until(() => e.seen.lookups.length === 3)
	} finally {
		open()
	}
	assert.equal(await pending, 3000)
	assert.ok(e.seen.timeouts.every((ms) => ms > 0 && ms <= 5000), String(e.seen.timeouts))
})

test('a lookup that hangs is given up after five seconds', async (t) => {
	const e = await env(t, {one: {images: ['acme/slow', 'acme/fast']}}, {manifests: {'acme/slow': never, 'acme/fast': layers(1000)}})
	await e.apps.procedures['appStore.registry'].run()
	t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: realNow()})
	const pending = track(e.size('one'))
	await until(() => e.seen.lookups.length === 2)
	t.mock.timers.tick(4900)
	await wait(20)
	assert.equal(pending.done, false)
	t.mock.timers.tick(100)
	await until(() => pending.done)
	t.mock.timers.reset()
	assert.equal(await pending.promise, 1000 + e.folders.one)
	assert.ok(e.seen.signals.every((signal) => signal.aborted))
})

test('all lookups together stop after about eight seconds', async (t) => {
	const images = Array.from({length: 40}, (_, i) => `acme/slow${i}`)
	const e = await env(t, {one: {images, installSize: 80_000}}, {manifests: Object.fromEntries(images.map((image) => [image, never]))})
	await e.apps.procedures['appStore.registry'].run()
	t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: realNow()})
	const pending = track(e.size('one'))
	await until(() => e.seen.lookups.length > 0)
	await wait(20)
	for (let i = 0; i < 16 && !pending.done; i++) {
		t.mock.timers.tick(500)
		await wait(10)
	}
	await until(() => pending.done)
	const started = e.seen.lookups.length
	t.mock.timers.tick(10_000)
	await wait(20)
	assert.equal(e.seen.lookups.length, started)
	t.mock.timers.reset()
	assert.equal(await pending.promise, 80_000)
})

test('sizes are kept for an hour and failures for a minute', async (t) => {
	const e = await env(t, {good: {images: ['acme/good']}, bad: {images: ['acme/bad'], installSize: 100}}, {manifests: {'acme/good': layers(1000)}})
	const start = realNow()
	t.mock.timers.enable({apis: ['Date'], now: start})
	assert.equal(await e.size('good'), 1000)
	assert.equal(await e.size('bad'), 100)
	e.state.manifests = {'acme/good': layers(2000), 'acme/bad': layers(3000)}
	t.mock.timers.tick(59_000)
	assert.equal(await e.size('good'), 1000)
	assert.equal(await e.size('bad'), 100)
	assert.equal(e.seen.lookups.length, 2)
	t.mock.timers.tick(2000)
	assert.equal(await e.size('bad'), 3000)
	t.mock.timers.tick(3_500_000)
	assert.equal(await e.size('good'), 1000)
	t.mock.timers.tick(60_000)
	assert.equal(await e.size('good'), 2000)
	t.mock.timers.reset()
	assert.deepEqual(e.seen.lookups, ['acme/good', 'acme/bad', 'acme/bad', 'acme/good'])
})

test('lookups in flight are shared and install reuses the review', async (t) => {
	let open
	const gate = new Promise((resolve) => (open = resolve))
	const e = await env(t, {one: {images: ['acme/same', 'acme/same']}, two: {images: ['acme/same']}}, {manifests: {'acme/same': () => gate.then(() => layers(1000))}})
	const both = Promise.all([e.review('one'), e.review('two')])
	await until(() => e.seen.lookups.length > 0)
	await wait(50)
	open()
	await both
	assert.deepEqual(e.seen.previews.map((p) => p.claims[0].amount).sort(), [1000, 2000])
	await assert.rejects(e.apps.procedures['apps.install'].run({appId: 'two'}), /reached the gate/)
	assert.deepEqual(e.seen.held, [{operation: 'app.install', machineId: 'server', claims: [{resource: 'disk', amount: 1000}]}])
	assert.deepEqual(e.seen.lookups, ['acme/same'])
})

test('the larger of the catalog install size and the measured total is used', async (t) => {
	const e = await env(t, {
		unknown: {images: ['acme/big', 'acme/none'], installSize: 5000},
		covered: {images: ['acme/big', 'acme/none'], installSize: 30_000},
		none: {images: ['acme/none'], installSize: 6000},
		larger: {images: ['acme/big'], installSize: 20_000},
		smaller: {images: ['acme/big', 'acme/here'], installSize: 5000},
		built: {installSize: 7000},
		plain: {images: ['acme/none']},
		bare: {},
		pair: {images: ['acme/big'], installSize: 1000, needs: ['unknown']},
	}, {manifests: {'acme/big': layers(10_000)}, local: {'acme/here': 4000}})
	assert.equal(await e.size('unknown'), 10_000)
	assert.equal(await e.size('covered'), 30_000)
	assert.equal(await e.size('none'), 6000)
	assert.equal(await e.size('larger'), 20_000)
	assert.equal(await e.size('smaller'), 14_000)
	assert.equal(await e.size('built'), 7000)
	assert.equal(await e.size('plain'), e.folders.plain)
	assert.equal(await e.size('bare'), e.folders.bare)
	assert.equal(await e.size('pair'), 20_000)
})
