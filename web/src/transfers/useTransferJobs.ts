import {useQuery, type QueryClient} from '@tanstack/react-query'

import {query, watchMutations} from '../api'
import {usePaceInterval} from '../data'
import {transferInterval} from '../pollInterval'
import type {TransferJob} from './TransferJobs'
import {createTransferWatch} from './watch'

const KEY = ['transfers.list']
let watched: QueryClient | null = null
const watch = createTransferWatch(() => void watched?.invalidateQueries({queryKey: KEY}))

export function watchTransferStarts(client: QueryClient) {
	watched = client
	return watchMutations(watch.begin)
}

export function useTransferJobs() {
	const idle = usePaceInterval('list', 'machines', 8_000)
	return useQuery({
		queryKey: KEY,
		queryFn: () => query<TransferJob[]>('transfers.list'),
		refetchInterval: (q) => transferInterval(q.state.data, idle, watch.starting()),
	})
}
