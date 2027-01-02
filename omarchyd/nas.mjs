import {RpcError} from './rpc.mjs'

export const NAS_HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9-]{1,63})*|\d{1,3}(?:\.\d{1,3}){3})$/
export const NAS_NAME = /^[^\\/:*?"<>|\x00-\x1f]{1,80}$/
const NAS_USER = /^[^\x00-\x1f"]{1,128}$/
const CONTROL = /[\x00-\x1f\x7f-\x9f]/

export function cleanNas(input = {}, {needShare = true, allowEmptyFolder = false} = {}) {
	let host = String(input.host ?? '').trim().replace(/^smb:\/\//i, '').replace(/^\\\\/, '').replace(/[\\/].*$/, '')
	let port = input.port == null || input.port === '' ? null : Number(input.port)
	const hp = /^(.+):(\d{1,5})$/.exec(host)
	if (hp) [host, port] = [hp[1], Number(hp[2])]
	if (!NAS_HOST.test(host)) throw new RpcError('BAD_REQUEST', 'Enter the NAS’s name or address, like nas.local or 192.168.1.20')
	if (port != null && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new RpcError('BAD_REQUEST', 'That port isn’t valid')
	const username = String(input.username ?? '').trim()
	if (!NAS_USER.test(username)) throw new RpcError('BAD_REQUEST', 'Enter the NAS account’s username')
	const domain = String(input.domain ?? '').trim()
	if (domain && !NAS_USER.test(domain)) throw new RpcError('BAD_REQUEST', 'That workgroup isn’t valid')
	const share = String(input.share ?? '').trim()
	if (needShare && !NAS_NAME.test(share)) throw new RpcError('BAD_REQUEST', 'Choose a share on the NAS')
	const folder = String(input.folder ?? (allowEmptyFolder ? '' : 'Omarchy Server'))
		.split('/')
		.map((p) => p.trim())
		.filter(Boolean)
	if (needShare && ((!folder.length && !allowEmptyFolder) || folder.length > 6 || folder.some((p) => !NAS_NAME.test(p) || p === '.' || p === '..'))) throw new RpcError('BAD_REQUEST', 'Name the folder with letters, numbers and spaces')
	return {host, ...(port ? {port} : {}), share, folder: folder.join('/'), username, ...(domain ? {domain} : {})}
}

export function cleanMountNas(input = {}) {
	const noPort = () => new RpcError('BAD_REQUEST', 'Scratch can’t use a custom NAS port.')
	if (input.port != null && input.port !== '') throw noPort()
	const {host, port, share, folder, username} = cleanNas({host: input.host, share: input.share, folder: input.folder, username: input.username}, {allowEmptyFolder: true})
	if (port) throw noPort()
	if (share.startsWith('-') || share === '.' || share === '..' || CONTROL.test(share)) throw new RpcError('BAD_REQUEST', 'Choose a share on the NAS')
	if (username.startsWith('-') || CONTROL.test(username)) throw new RpcError('BAD_REQUEST', 'Enter the NAS account’s username')
	return {host, share, folder, username}
}

export function checkNasPassword(password) {
	if (typeof password !== 'string' || /[\r\n\0]/.test(password)) throw new RpcError('BAD_REQUEST', 'That password isn’t valid')
	return password
}
