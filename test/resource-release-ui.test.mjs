import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {build} from 'esbuild'

const STUBS = {
	'jsx-runtime': 'export const jsx = (type, props, key) => ({type, props, key}); export const jsxs = jsx; export const Fragment = "fragment"',
	'@tanstack/react-query': 'export const useQuery = (options) => { globalThis.releaseUi.query = options; return {data: options.enabled ? globalThis.releaseUi.jobs : undefined} }',
	api: 'export const query = async (path) => path',
	data: 'export const useUser = () => ({data: {role: globalThis.releaseUi.role}})',
	formSheet: 'export const useSave = () => ({isPending: false, mutate: (action) => globalThis.releaseUi.sent.push(action)})',
	ui: 'export const Group = "Group"; export const Row = "Row"; export const useConfirm = () => async (ask) => { globalThis.releaseUi.asked.push(ask); return globalThis.releaseUi.yes }',
}
const built = await build({
	stdin: {contents: "export {ResourceJobs} from './ResourceJobs'", resolveDir: fileURLToPath(new URL('../web/src', import.meta.url))},
	bundle: true,
	format: 'esm',
	jsx: 'automatic',
	write: false,
	logLevel: 'silent',
	plugins: [{
		name: 'stubs',
		setup(b) {
			b.onResolve({filter: /.*/}, (args) => {
				const name = args.path === '@tanstack/react-query' ? args.path : args.path.split('/').at(-1)
				return STUBS[name] ? {path: name, namespace: 'stub'} : null
			})
			b.onLoad({filter: /.*/, namespace: 'stub'}, (args) => ({contents: STUBS[args.path]}))
		},
	}],
})
const {ResourceJobs} = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)

const stuck = {id: 'job1', state: 'unresolved', operation: 'scratch.write', machineId: 'scratch', steps: [{operation: 'scratch.write', machineId: 'scratch'}, {operation: 'vm.create', machineId: 'server'}], stepIndex: 0, usesScratch: true, note: 'Copies kept in /mnt/scratch.'}

function render({role = 'owner', jobs = [stuck], yes = true} = {}) {
	globalThis.releaseUi = {role, jobs, yes, asked: [], sent: []}
	return ResourceJobs()
}

function all(node, type, out = []) {
	if (Array.isArray(node)) for (const child of node) all(child, type, out)
	else if (node && typeof node === 'object') {
		if (node.type === type) out.push(node)
		all(node.props?.children, type, out)
		all(node.props?.trailing, type, out)
	}
	return out
}

const text = (node) => (Array.isArray(node) ? node.map(text).join(' ') : node && typeof node === 'object' ? text(node.props?.children) : node == null || node === false ? '' : String(node))
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('nothing shows without an unresolved job or for a member', () => {
	assert.equal(render({jobs: []}), null)
	assert.equal(render({jobs: ['running', 'queued', 'confirmed', 'released'].map((state) => ({...stuck, state}))}), null)
	assert.equal(render({jobs: {}}), null)
	assert.equal(render({role: 'member'}), null)
	assert.equal(globalThis.releaseUi.query.enabled, false)
})

test('the owner sees the job and its note, polled gently', async () => {
	const [row, ...rest] = all(render({jobs: [stuck, {...stuck, id: 'job2', state: 'queued'}]}), 'Row')
	assert.equal(rest.length, 0)
	assert.match(row.props.label, /machine/i)
	assert.match(text(row.props.sub), /Copies kept in \/mnt\/scratch\./)
	const {query} = globalThis.releaseUi
	assert.equal(await query.queryFn(), 'resource.jobs')
	assert.ok(query.refetchInterval >= 15_000)
	const [bare] = all(render({jobs: [{...stuck, note: undefined, operation: 'odd.thing', steps: [{operation: 'odd.thing'}]}]}), 'Row')
	assert.match(bare.props.label, /odd\.thing/)
	assert.ok(text(bare.props.sub).length > 0)
})

test('Release asks first and then releases that job', async () => {
	let [button] = all(render({yes: false}), 'button')
	assert.equal(text(button), 'Release')
	await button.props.onClick()
	await settle()
	assert.match(globalThis.releaseUi.asked[0].body, /scratch files/i)
	assert.match(globalThis.releaseUi.asked[0].body, /queued work/i)
	assert.deepEqual(globalThis.releaseUi.sent, [])
	;[button] = all(render(), 'button')
	await button.props.onClick()
	await settle()
	assert.equal(globalThis.releaseUi.sent.length, 1)
	assert.equal(globalThis.releaseUi.sent[0].path, 'resource.release')
	assert.deepEqual(globalThis.releaseUi.sent[0].input, {jobId: 'job1'})
	assert.deepEqual(globalThis.releaseUi.sent[0].refresh, ['resource.jobs'])
})

test('the control sits on Home and beside Scratch in Settings', () => {
	const read = (name) => readFileSync(new URL(`../web/src/screens/${name}`, import.meta.url), 'utf8')
	assert.match(read('Home.tsx'), /<ResourceJobs \/>/)
	assert.match(read('ServerSettings.tsx'), /<ResourceScratch \/>\s*<\/Fold>\s*<ResourceJobs \/>/)
})
