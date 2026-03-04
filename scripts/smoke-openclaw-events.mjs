import {
  createTRPCClient,
  httpBatchLink,
  splitLink,
  unstable_httpSubscriptionLink,
} from '@trpc/client'
import superjson from 'superjson'

const url = 'http://127.0.0.1:3002/api/trpc'

const trpc = createTRPCClient({
  links: [
    splitLink({
      condition: (op) => op.type === 'subscription',
      true: unstable_httpSubscriptionLink({ url, transformer: superjson }),
      false: httpBatchLink({ url, transformer: superjson }),
    }),
  ],
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const started = Date.now()
  const ttlMs = Number(process.env.TTL_MS || 20000)

  const res = await trpc.openclaw.connect.mutate()
  console.log('[connect]', JSON.stringify(res))

  let execCount = 0
  let actionCount = 0
  let sessionCount = 0

  const sub = trpc.openclaw.events.subscribe(undefined, {
    onData(data) { 
      if (data?.type === 'exec') execCount++
      if (data?.type === 'action') actionCount++
      if (data?.type === 'session') sessionCount++
      if (data?.type === 'exec') {
        const e = data.execEvent || {}
        console.log('[exec]', e.eventType, 'runId=', e.runId, 'pid=', e.pid)
      }
    },
    onError(err) {
      console.error('[sub:error]', err)
    },
  })

  while (Date.now() - started < ttlMs) {
    await sleep(250)
  }

  sub.unsubscribe()
  console.log('[done]', { execCount, actionCount, sessionCount })
}

main().catch((e) => {
  console.error('fatal', e)
  process.exit(1)
})
