#!/usr/bin/env node
import {readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {brotliCompressSync, constants, gzipSync} from 'node:zlib'

import {VARIANTS, isCompressible} from '../server/precompressed-assets.mjs'

const MIN_BYTES = 1024
// Quality 11 takes over ten times longer on low-power servers for under a tenth more savings.
const BROTLI_QUALITY = 9

const compress = {
	br: (body) => brotliCompressSync(body, {params: {[constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: body.length}}),
	gzip: (body) => gzipSync(body, {level: 9}),
}

export function precompressAssets(dir) {
	let written = 0
	for (const entry of readdirSync(dir, {withFileTypes: true})) {
		const path = join(dir, entry.name)
		if (entry.isDirectory()) written += precompressAssets(path)
		if (!entry.isFile() || !isCompressible(entry.name)) continue
		const body = readFileSync(path)
		for (const {encoding, suffix} of VARIANTS) {
			const packed = body.length >= MIN_BYTES ? compress[encoding](body) : null
			if (packed && packed.length < body.length) {
				writeFileSync(path + suffix, packed)
				written++
			} else rmSync(path + suffix, {force: true})
		}
	}
	return written
}

if (import.meta.main) {
	const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'assets')
	console.log(`Wrote ${precompressAssets(dir)} precompressed assets`)
}
