import assert from 'node:assert/strict'
import {afterEach, test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {build} from 'esbuild'

import {ApiError, mutate, query} from '../web/src/api.ts'

const REASON = 'This request can proceed only after the jobs ahead of it complete.'
const QUEUED = {queued: true, jobId: 'abc', reasons: [REASON, 'It interferes with vm.create.']}
const originalFetch = globalThis.fetch
afterEach(() => {
	globalThis.fetch = originalFetch
})

function answer(data, status = 200) {
	globalThis.fetch = async () => new Response(JSON.stringify(status === 200 ? {data} : {error: data}), {status})
}

const STUBS = {
	react: 'export const createContext = () => ({}); export const useContext = () => null; export const useCallback = (f) => f; export const useMemo = (f) => f(); export const useSyncExternalStore = () => null; export const useEffect = () => {}; export const useRef = (current) => ({current})',
	'@tanstack/react-query': 'export const useMutation = (options) => options; export const useQuery = (options) => options; export const useQueryClient = () => ({invalidateQueries() {}, setQueryData() { globalThis.queuedUi.added = true }})',
	ui: 'export const useToast = () => (text, error) => globalThis.queuedUi.toasts.push({text, error: Boolean(error)}); export const isAppBusy = () => false',
}
const built = await build({
	stdin: {
		contents: "export {useAction} from './data'; export {useMachineAction} from './machines/api'; export {useContainerAction} from './containers/containerModel'",
		resolveDir: fileURLToPath(new URL('../web/src', import.meta.url)),
	},
	bundle: true,
	format: 'esm',
	write: false,
	logLevel: 'silent',
	plugins: [{
		name: 'stubs',
		setup(b) {
			b.onResolve({filter: /^(react|@tanstack\/react-query|\.\.?\/ui)$/}, (args) => ({path: args.path.endsWith('/ui') ? 'ui' : args.path, namespace: 'stub'}))
			b.onLoad({filter: /.*/, namespace: 'stub'}, (args) => ({contents: STUBS[args.path]}))
		},
	}],
})
const hooks = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)

async function run(hook) {
	globalThis.queuedUi = {toasts: [], added: false}
	const options = hooks[hook]()
	const action = {path: 'apps.install', input: {}, done: 'Installing', adding: [{id: 'sys', name: 'Sys'}]}
	try {
		options.onSuccess(await options.mutationFn(action), action)
	} catch (error) {
		options.onError(error, action, undefined)
	}
	return globalThis.queuedUi
}

test('mutate rejects a queued answer with its first reason', async () => {
	answer(QUEUED)
	await assert.rejects(mutate('machines.start', {id: 'one'}), (error) => {
		assert.ok(error instanceof ApiError)
		assert.equal(error.code, 'QUEUED')
		assert.equal(error.message, REASON)
		return true
	})
	answer({queued: true, jobId: 'abc'})
	await assert.rejects(mutate('machines.start', {id: 'one'}), (error) => error.code === 'QUEUED' && error.message.length > 0)
})

test('other answers pass through unchanged', async () => {
	for (const data of [null, true, 'ok', [QUEUED], {id: 'one'}, {queued: true}, {queued: true, jobId: 4}, {queued: 'yes', jobId: 'abc'}, {verdict: 'queue', jobId: 'abc'}]) {
		answer(data)
		assert.deepEqual(await mutate('machines.start', {}), data)
	}
	answer(QUEUED)
	assert.deepEqual(await query('resource.jobs'), QUEUED)
})

for (const hook of ['useAction', 'useMachineAction', 'useContainerAction']) {
	test(`${hook} shows a queued answer as a neutral toast`, async () => {
		answer(QUEUED)
		assert.deepEqual(await run(hook), {toasts: [{text: REASON, error: false}], added: false})
		answer({message: 'No room', code: 'PRECONDITION_FAILED'}, 412)
		assert.deepEqual((await run(hook)).toasts, [{text: 'No room', error: true}])
		answer(true)
		assert.deepEqual((await run(hook)).toasts, [{text: 'Installing', error: false}])
	})
}
