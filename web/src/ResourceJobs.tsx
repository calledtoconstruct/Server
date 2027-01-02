import {useQuery} from '@tanstack/react-query'

import {query} from './api'
import {useUser} from './data'
import {isOwner} from './isOwner'
import {useSave} from './screens/formSheet'
import {Group, Row, useConfirm} from './ui'

type ResourceJob = {id: string; state: string; operation?: string | null; steps?: {operation?: string; machineId?: string}[]; note?: string}

const NAMES: Record<string, string> = {
	'vm.create': 'Create a virtual machine',
	'vm.start': 'Start a virtual machine',
	'vm.clone': 'Clone a virtual machine',
	'vm.import': 'Import a disk image',
	'vm.addDisk': 'Add a disk to a virtual machine',
	'vm.resize': 'Resize a virtual machine’s disk',
	'vm.backup': 'Back up a virtual machine',
	'vm.restore': 'Restore a virtual machine',
	'container.create': 'Create a container',
	'container.start': 'Start a container',
	'container.clone': 'Clone a container',
	'container.resize': 'Resize a container',
	'container.backup': 'Back up a container',
	'container.restore': 'Restore a container',
	'container.move': 'Move a container',
	'app.install': 'Install an app',
	'app.move': 'Move an app',
	'guest.clear': 'Exchange virtual machines',
}

function jobName(job: ResourceJob) {
	const operation = job.steps?.find((step) => step?.operation && step.machineId !== 'scratch' && !step.operation.startsWith('scratch.'))?.operation ?? job.operation ?? ''
	if (Object.hasOwn(NAMES, operation)) return NAMES[operation]
	if (operation.startsWith('guest.move')) return 'Move a machine'
	return operation || 'Unfinished job'
}

export function ResourceJobs() {
	const owner = isOwner(useUser().data)
	const jobs = useQuery({
		queryKey: ['resource.jobs'],
		queryFn: () => query<ResourceJob[]>('resource.jobs'),
		enabled: owner,
		retry: false,
		refetchInterval: 30_000,
	})
	const confirm = useConfirm()
	const save = useSave()
	const stuck = owner && Array.isArray(jobs.data) ? jobs.data.filter((job) => job?.state === 'unresolved') : []
	if (!stuck.length) return null

	const release = async (job: ResourceJob) => {
		const yes = await confirm({
			title: 'Release this job?',
			body: `${jobName(job)}: releasing it keeps any scratch files and lets queued work start.`,
			confirm: 'Release',
			icon: 'alert',
		})
		if (yes) save.mutate({path: 'resource.release', input: {jobId: job.id}, done: 'Job released', refresh: ['resource.jobs']})
	}

	return (
		<Group className="wrap-sub" title="Needs your attention" footer="Queued work waits until this is released.">
			{stuck.map((job) => (
				<Row
					key={job.id}
					icon="alert"
					color="var(--orange, var(--peach))"
					label={jobName(job)}
					sub={<span style={{overflowWrap: 'anywhere'}}>{job.note || 'This job stopped before it finished. Check that nothing was left half done.'}</span>}
					trailing={
						<button type="button" className="btn small" disabled={save.isPending} onClick={() => release(job)}>
							Release
						</button>
					}
				/>
			))}
		</Group>
	)
}
