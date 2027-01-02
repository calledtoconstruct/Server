import {stat} from 'node:fs/promises'
import {extname, join, resolve, sep} from 'node:path'
import express from 'express'

const COMPRESSIBLE = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.json', '.map', '.svg', '.txt', '.xml', '.wasm', '.ttf', '.otf'])

export const VARIANTS = [
	{encoding: 'br', suffix: '.br'},
	{encoding: 'gzip', suffix: '.gz'},
]

export const isCompressible = (name) => COMPRESSIBLE.has(extname(name).toLowerCase())

function qualities(header) {
	const out = new Map()
	for (const part of String(header ?? '').split(',')) {
		const [rawName, ...params] = part.toLowerCase().split(';').map((s) => s.trim())
		if (!rawName) continue
		const name = rawName === 'x-gzip' ? 'gzip' : rawName
		const q = params.find((p) => p.startsWith('q='))
		const value = q === undefined ? 1 : Number(q.slice(2))
		out.set(name, value > 0 && value <= 1 ? value : 0)
	}
	return out
}

export function acceptedEncodings(header) {
	const q = qualities(header)
	const identity = q.get('identity') ?? 0
	return VARIANTS.map(({encoding}) => ({encoding, q: q.get(encoding) ?? q.get('*') ?? 0}))
		.filter((v) => v.q > 0 && v.q >= identity)
		.sort((a, b) => b.q - a.q)
		.map((v) => v.encoding)
}

function assetPath(root, urlPath) {
	let decoded
	try {
		decoded = decodeURIComponent(urlPath)
	} catch {
		return null
	}
	if (/[\0\\]/.test(decoded)) return null
	const parts = decoded.slice(1).split('/')
	if (parts.some((p) => !p || p.startsWith('.'))) return null
	const full = resolve(root, ...parts)
	return full.startsWith(root + sep) ? parts.join('/') : null
}

const isFile = (path) => stat(path).then((s) => s.isFile(), () => false)

function contentType(name) {
	const {mime} = express.static
	const type = mime.lookup(name)
	const charset = mime.charsets.lookup(type)
	return type + (charset ? `; charset=${charset}` : '')
}

export function precompressedAssets(dir, cacheOptions) {
	const root = resolve(dir)
	return async (req, res, next) => {
		if (req.method !== 'GET' && req.method !== 'HEAD') return next()
		const asset = assetPath(root, req.path)
		if (!asset || !isCompressible(asset)) return next()
		res.vary('Accept-Encoding')
		const accepted = req.headers.range ? [] : acceptedEncodings(req.headers['accept-encoding'])
		if (!accepted.length || !(await isFile(join(root, asset)))) return next()
		for (const encoding of accepted) {
			const variant = asset + VARIANTS.find((v) => v.encoding === encoding).suffix
			if (!(await isFile(join(root, variant)))) continue
			return res.sendFile(variant, {
				...cacheOptions,
				root,
				acceptRanges: false,
				headers: {'Content-Type': contentType(asset), 'Content-Encoding': encoding},
			}, (error) => {
				if (!error) return
				if (res.headersSent) return next(error)
				res.removeHeader('Content-Type')
				res.removeHeader('Content-Encoding')
				next()
			})
		}
		next()
	}
}
