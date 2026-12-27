import { launch } from 'orbibrowser'

// Only integration tests need a client. Use Chromium's existing profile context.
export async function withContext(options, check) {
  const { chromium } = await import('playwright-core')
  const instance = await launch(options)
  try {
    const client = await chromium.connectOverCDP(instance.wsEndpoint, { noDefaults: true })
    try { return await check(client.contexts()[0], client) }
    finally { await client.close() }
  } finally { await instance.close() }
}
