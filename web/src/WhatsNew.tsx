import {useEffect, useState} from 'react'

import type {Release} from './changelog'
import {Icon} from './icons'
import {Sheet, SheetHeader, useToast} from './ui'

const loadChangelog = async () => {
	const changelog = await import('./changelog').catch(() => null)
	if (!changelog) throw new Error('Couldn’t load the release notes')
	return changelog
}

const SEEN_KEY = 'touch.seenVersion'
const readSeen = () => {
	try {
		return localStorage.getItem(SEEN_KEY)
	} catch {
		return null
	}
}
const markSeen = (v: string) => {
	try {
		localStorage.setItem(SEEN_KEY, v)
	} catch {}
}

function WhatsNewSheet({releases, version, onClose}: {releases: Release[]; version: string; onClose: () => void}) {
	return (
		<Sheet open onClose={onClose} label="What’s new">
			<SheetHeader
				icon={
					<span className="sheet-icon" style={{background: 'linear-gradient(135deg, var(--accent), var(--pink))'}}>
						<Icon name="sparkle" size={28} />
					</span>
				}
				title="What’s new"
				subtitle={`MODC ${version}`}
				onClose={onClose}
			/>
			<div className="screen whats-new">
				{releases.map((r) => (
					<article key={r.version}>
						<h3>
							{r.title}
							<span className="muted num">
								{r.version} · {new Date(`${r.date}T12:00:00`).toLocaleDateString(undefined, {month: 'short', day: 'numeric'})}
							</span>
						</h3>
						{r.added?.length ? (
							<ul>
								{r.added.map((t) => (
									<li key={t}>
										<span className="tag new">New</span>
										{t}
									</li>
								))}
							</ul>
						) : null}
						{r.fixed?.length ? (
							<ul>
								{r.fixed.map((t) => (
									<li key={t}>
										<span className="tag fix">Fixed</span>
										{t}
									</li>
								))}
							</ul>
						) : null}
					</article>
				))}
				<button className="btn primary block" onClick={onClose}>
					Got it
				</button>
			</div>
		</Sheet>
	)
}

export function WhatsNewOnUpdate({version, onDone}: {version: string; onDone?: () => void}) {
	const [releases, setReleases] = useState<Release[] | null>(null)
	useEffect(() => {
		const seen = readSeen()
		if (seen === version) return onDone?.()
		let live = true
		let t = 0
		const pause = new Promise<void>((resolve) => (t = window.setTimeout(resolve, 900)))
		loadChangelog().then(
			({unseen}) => {
				if (!live) return
				const list = unseen(version, seen)
				if (list.length) return void pause.then(() => live && setReleases(list))
				markSeen(version)
				onDone?.()
			},
			() => live && onDone?.(),
		)
		return () => {
			live = false
			window.clearTimeout(t)
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [version])
	if (!releases) return null
	return (
		<WhatsNewSheet
			releases={releases}
			version={version}
			onClose={() => {
				markSeen(version)
				setReleases(null)
				onDone?.()
			}}
		/>
	)
}

export function WhatsNewHistory({version, onClose}: {version: string; onClose: () => void}) {
	const toast = useToast()
	const [releases, setReleases] = useState<Release[] | null>(null)
	useEffect(() => {
		let live = true
		loadChangelog().then(
			({unseen}) => live && setReleases(unseen(version, '0.0.0').slice(0, 12)),
			(e: Error) => {
				if (!live) return
				toast(e.message, true)
				onClose()
			},
		)
		return () => {
			live = false
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [version])
	return releases && <WhatsNewSheet releases={releases} version={version} onClose={onClose} />
}
