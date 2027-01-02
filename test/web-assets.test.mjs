import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {existsSync} from 'node:fs'
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync} from 'node:zlib'

import {precompressAssets} from '../scripts/precompress-assets.mjs'
import {createApp} from '../server/app.mjs'
import {acceptedEncodings} from '../server/precompressed-assets.mjs'
import {createStore} from '../server/store.mjs'

const script = Buffer.from('export const greeting = "hello from the web app"\n'.repeat(100))
const br = brotliCompressSync(script)
const gz = gzipSync(script)

async function tempDir(t) {
	const dir = await mkdtemp(join(os.tmpdir(), 'web-assets-'))
	t.after(() => rm(dir, {recursive: true, force: true}))
	return dir
}

async function startApp(t, files) {
	const root = await tempDir(t)
	const staticDir = join(root, 'dist')
	await mkdir(join(staticDir, 'assets'), {recursive: true})
	await writeFile(join(staticDir, 'index.html'), '<!doctype html>')
	for (const [name, body] of Object.entries(files)) {
		await mkdir(join(staticDir, name, '..'), {recursive: true})
		await writeFile(join(staticDir, name), body)
	}
	const store = await createStore(join(root, 'store'))
	const app = createApp({store, staticDir, relayPortBase: 0, relayHost: '127.0.0.1'})
	const server = await new Promise((r) => {
		const s = app.listen(0, '127.0.0.1', () => r(s))
	})
	t.after(async () => {
		app.closeRelays()
		await new Promise((r) => server.close(r))
	})
	return (path, headers = {}, method = 'GET') =>
		new Promise((resolve, reject) => {
			const req = http.request({host: '127.0.0.1', port: server.address().port, path, headers, method, agent: false}, (res) => {
				const chunks = []
				res.on('data', (c) => chunks.push(c))
				res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)}))
			})
			req.on('error', reject)
			req.end()
		})
}

const allVariants = {'assets/app-abc.js': script, 'assets/app-abc.js.br': br, 'assets/app-abc.js.gz': gz}

test('precompression writes smaller .br and .gz files beside compressible assets', async (t) => {
	const dir = await tempDir(t)
	await mkdir(join(dir, 'nested'))
	for (const name of ['app.js', 'worker.mjs', 'app.css', 'nested/icon.svg']) await writeFile(join(dir, name), script)
	await precompressAssets(dir)
	for (const name of ['app.js', 'worker.mjs', 'app.css', 'nested/icon.svg']) {
		const b = await readFile(join(dir, `${name}.br`))
		const g = await readFile(join(dir, `${name}.gz`))
		assert.ok(b.length < script.length && g.length < script.length, name)
		assert.ok(brotliDecompressSync(b).equals(script), name)
		assert.ok(gunzipSync(g).equals(script), name)
	}
})

test('precompression skips small files, incompressible types, and results that are not smaller', async (t) => {
	const dir = await tempDir(t)
	await writeFile(join(dir, 'small.js'), script.subarray(0, 1023))
	await writeFile(join(dir, 'edge.js'), script.subarray(0, 1024))
	await writeFile(join(dir, 'font.woff2'), script)
	await writeFile(join(dir, 'noise.js'), randomBytes(4096))
	await precompressAssets(dir)
	assert.deepEqual((await readdir(dir)).sort(), ['edge.js', 'edge.js.br', 'edge.js.gz', 'font.woff2', 'noise.js', 'small.js'])
})

test('precompression drops a stale variant when run again', async (t) => {
	const dir = await tempDir(t)
	await writeFile(join(dir, 'noise.js'), randomBytes(4096))
	await writeFile(join(dir, 'noise.js.gz'), gz)
	await precompressAssets(dir)
	assert.equal(existsSync(join(dir, 'noise.js.gz')), false)
})

test('npm run build precompresses after vite build', async () => {
	const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
	assert.match(pkg.scripts.build, /^vite build && node scripts\/precompress-assets\.mjs$/)
})

test('accepted encodings follow quality values and prefer brotli on a tie', () => {
	assert.deepEqual(acceptedEncodings('gzip, deflate, br, zstd'), ['br', 'gzip'])
	assert.deepEqual(acceptedEncodings('GZIP'), ['gzip'])
	assert.deepEqual(acceptedEncodings('x-gzip'), ['gzip'])
	assert.deepEqual(acceptedEncodings('br;q=0.5, gzip;q=0.9'), ['gzip', 'br'])
	assert.deepEqual(acceptedEncodings('br;q=0, gzip'), ['gzip'])
	assert.deepEqual(acceptedEncodings('*'), ['br', 'gzip'])
	assert.deepEqual(acceptedEncodings('*, br;q=0'), ['gzip'])
	assert.deepEqual(acceptedEncodings('gzip;q=0.5, identity'), [])
	for (const none of [undefined, '', 'identity', 'deflate', '*;q=0', 'gzip;q=nope']) assert.deepEqual(acceptedEncodings(none), [], String(none))
})

test('/assets serves the best precompressed variant with the original type and caching', async (t) => {
	const get = await startApp(t, allVariants)
	const plain = await get('/assets/app-abc.js')
	for (const [accept, encoding, body] of [
		['gzip, deflate, br', 'br', br],
		['gzip, deflate', 'gzip', gz],
	]) {
		const res = await get('/assets/app-abc.js?v=1', {'accept-encoding': accept})
		assert.equal(res.status, 200)
		assert.equal(res.headers['content-encoding'], encoding)
		assert.equal(res.headers['content-type'], plain.headers['content-type'])
		assert.match(res.headers.vary, /Accept-Encoding/i)
		assert.match(res.headers['cache-control'], /immutable/)
		assert.equal(res.headers['cache-control'], plain.headers['cache-control'])
		assert.equal(Number(res.headers['content-length']), body.length)
		assert.ok(res.body.equals(body))
	}
	const head = await get('/assets/app-abc.js', {'accept-encoding': 'br'}, 'HEAD')
	assert.equal(head.status, 200)
	assert.equal(head.headers['content-encoding'], 'br')
	assert.equal(head.body.length, 0)
})

test('/assets falls back to the next variant or the plain file', async (t) => {
	const get = await startApp(t, {...allVariants, 'assets/gz-only.js': script, 'assets/gz-only.js.gz': gz, 'assets/plain.js': script})
	const second = await get('/assets/gz-only.js', {'accept-encoding': 'br, gzip'})
	assert.equal(second.headers['content-encoding'], 'gzip')
	assert.ok(second.body.equals(gz))

	for (const [path, headers] of [
		['/assets/app-abc.js', {}],
		['/assets/app-abc.js', {'accept-encoding': 'identity'}],
		['/assets/app-abc.js', {'accept-encoding': 'br;q=0, gzip;q=0'}],
		['/assets/gz-only.js', {'accept-encoding': 'br'}],
		['/assets/plain.js', {'accept-encoding': 'br, gzip'}],
	]) {
		const res = await get(path, headers)
		assert.equal(res.status, 200, path)
		assert.equal(res.headers['content-encoding'], undefined, path)
		assert.match(res.headers.vary, /Accept-Encoding/i)
		assert.match(res.headers['cache-control'], /immutable/)
		assert.ok(res.body.equals(script), path)
	}

	const range = await get('/assets/app-abc.js', {'accept-encoding': 'br', range: 'bytes=0-5'})
	assert.equal(range.status, 206)
	assert.equal(range.headers['content-encoding'], undefined)
	assert.equal(range.body.toString(), 'export')

	assert.equal((await get('/assets/missing.js', {'accept-encoding': 'br'})).status, 404)
	assert.equal((await get('/assets/app-abc.js', {'accept-encoding': 'br'}, 'POST')).status, 404)
})

test('/assets never serves a precompressed file from outside the assets folder', async (t) => {
	const get = await startApp(t, {
		'secret.js': script,
		'secret.js.br': br,
		'assets/.hidden.js': script,
		'assets/.hidden.js.br': br,
		'assets/orphan.js.br': br,
	})
	for (const path of [
		'/assets/../secret.js',
		'/assets/%2e%2e/secret.js',
		'/assets/..%2fsecret.js',
		'/assets/..%5csecret.js',
		'/assets/%2e%2e%2fsecret.js',
		'/assets/.hidden.js',
		'/assets/orphan.js',
		'/assets/a%00.js',
		'/assets/%E0%A4%A.js',
	]) {
		const res = await get(path, {'accept-encoding': 'br'})
		assert.ok(res.status >= 400 && res.status < 500, `${path} gave ${res.status}`)
		assert.equal(res.headers['content-encoding'], undefined, path)
	}
})
