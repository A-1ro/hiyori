import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const { buildSync } = createRequire(import.meta.resolve('vite'))('esbuild')
const userId = '700000000000000001'
const lookupUrl = `https://discord.com/api/v10/users/${userId}`

// Bundle the real claimer into native workerd. Mocking global fetch would hide
// RequestInit validation: redirect:error is unavailable with our compatibility
// settings unless a newer runtime's fetch_redirect_error flag is enabled.
const script = buildSync({
  stdin: {
    contents: `
      import { createInviteClaimer } from ${JSON.stringify(fileURLToPath(new URL('../src/server/auth/claim-invites.ts', import.meta.url)))};
      export default {
        async fetch() {
          let writes = 0;
          const DB = {
            prepare() {
              return {
                async first() { return { pending: 1 }; },
                bind() { return { async run() { writes++; } }; }
              };
            }
          };
          await createInviteClaimer()({ DB, DISCORD_BOT_TOKEN: 'fixture-only' }, '${userId}');
          return Response.json({ writes });
        }
      };
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
}).outputFiles[0].text

for (const tool of ['wrangler', '@cloudflare/vitest-pool-workers']) {
  const toolRequire = createRequire(import.meta.resolve(tool))
  const { Miniflare, convertV4MiniflareOptions } = toolRequire('miniflare')

  async function harness(t) {
    const calls = []
    let status = 200
    let location = false
    const worker = new Miniflare({
      ...convertV4MiniflareOptions({
        modules: true,
        compatibilityDate: '2026-05-01',
        compatibilityFlags: ['nodejs_compat'],
        script,
        outboundService: async (request) => {
          calls.push(request.url)
          assert.equal(request.url, lookupUrl, 'never contact a redirect destination')
          assert.equal(request.headers.get('Authorization'), 'Bot fixture-only')
          if (status === 200) {
            return Response.json({ id: userId, username: 'invited_current', discriminator: '0' })
          }
          return new Response(null, {
            status,
            headers: location ? { Location: 'https://redirect-destination.invalid/profile' } : {},
          })
        },
      }),
      cf: false,
      telemetry: { enabled: false },
    })
    t.after(() => worker.dispose())
    return {
      calls,
      async lookup(nextStatus, withLocation = false) {
        status = nextStatus
        location = withLocation
        calls.length = 0
        return (await worker.dispatchFetch('http://localhost/')).json()
      },
    }
  }

  test(`${tool} can verify a pending invite using native fetch`, { timeout: 30000 }, async (t) => {
    const fixture = await harness(t)
    assert.deepEqual(await fixture.lookup(200), { writes: 1 })
    assert.deepEqual(fixture.calls, [lookupUrl])
  })

  test(`${tool} rejects redirects without forwarding the Bot credential`, { timeout: 30000 }, async (t) => {
    const fixture = await harness(t)
    for (const status of [301, 302, 303, 307, 308]) {
      for (const location of [false, true]) {
        assert.deepEqual(await fixture.lookup(status, location), { writes: 0 }, `${status}, Location:${location}`)
        assert.deepEqual(fixture.calls, [lookupUrl])
      }
    }
  })
}
