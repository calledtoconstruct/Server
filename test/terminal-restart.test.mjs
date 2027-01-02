import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {EventEmitter, once} from 'node:events'
import {test} from 'node:test'

import {createTerminalSessions} from '../omarchyd/terminal.mjs'
import {relayCloseCode} from '../server/app.mjs'
import {terminalCloseOutcome} from '../web/src/terminalClose.ts'

const skip = spawnSync('sh', ['-c', 'command -v script']).status === 0 ? false : 'script is not installed'
const shell = {cwd: '/tmp', home: '/tmp'}

const fakeTmux = (command = ['sleep', '30']) => ({
	has: async () => false,
	attachCommand: async () => command,
	kill: async () => {},
	list: async () => [],
	buffer: async () => '',
})

const fake = () => Object.assign(new EventEmitter(), {
	OPEN: 1,
	readyState: 1,
	send() {},
	close(code, reason) {
		if (this.readyState !== 1) return
		this.readyState = 3
		this.emit('close', code, reason)
	},
})

const seen = async (closed) => {
	const [code, reason] = await closed
	const relayed = relayCloseCode(code)
	return terminalCloseOutcome({opened: true, shellEnded: relayed === 1000 && reason === 'Shell ended', onComputer: false, reason, code: relayed}).state
}

test('a kept shell reconnects after the server restarts', {skip}, async () => {
	const sessions = createTerminalSessions({tmux: fakeTmux()})
	const ws = fake()
	const closed = once(ws, 'close')
	await sessions.attach(ws, {userId: 'owner', tab: '2', cols: 80, rows: 24, shell})
	sessions.close()
	assert.equal(await seen(closed), 'lost')
	assert.equal(sessions.list().length, 0)
})

test('a shell that ends with the server still says it ended', {skip}, async () => {
	const sessions = createTerminalSessions({tmux: fakeTmux()})
	const ws = fake()
	const closed = once(ws, 'close')
	await sessions.attach(ws, {userId: 'owner', appId: 'wiki', cols: 80, rows: 24, shell: {...shell, command: ['sleep', '30']}})
	sessions.close()
	assert.equal(await seen(closed), 'closed')
})

test('exiting a kept shell or closing its tab still says it ended', {skip}, async () => {
	const exiting = createTerminalSessions({tmux: fakeTmux(['sleep', '0.2'])})
	const a = fake()
	const exited = once(a, 'close')
	await exiting.attach(a, {userId: 'owner', cols: 80, rows: 24, shell})
	assert.equal(await seen(exited), 'closed')

	const sessions = createTerminalSessions({tmux: fakeTmux()})
	const b = fake()
	const dropped = once(b, 'close')
	await sessions.attach(b, {userId: 'owner', tab: '2', cols: 80, rows: 24, shell})
	await sessions.closeTab('owner', '2')
	assert.equal(await seen(dropped), 'closed')
})
