import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRehearsalConfig, rehearsalAblyKey, rehearsalDatabaseUrl } from './rehearsal-config'

class FixtureOutput<T> {
  constructor(readonly value: T) {}

  apply<U>(convert: (input: T) => U): FixtureOutput<U> {
    return new FixtureOutput(convert(this.value))
  }
}

const stage = 'rehearsal-multi-branch'
const neonHost = 'ep-rehearsal-fixture.c-2.ap-southeast-1.aws.neon.tech'
const cert = 'arn:aws:acm:us-east-1:012345678901:certificate/00000000-0000-0000-0000-000000000001'
const invoiceStagingOrigin = 'https://invoice-staging.theroyalglow.in'
const inputs = {
  REHEARSAL_DOMAIN: 'staging.example.com',
  REHEARSAL_CERTIFICATE_ARN: cert,
  REHEARSAL_NEON_HOST: neonHost,
  REHEARSAL_ABLY_APP_ID: 'staging-app',
  PRODUCTION_ABLY_APP_ID: 'production-app',
  REHEARSAL_QSTASH_URL: 'https://qstash-eu-central-1.upstash.io',
  REHEARSAL_CMS_ORIGIN: 'https://cms.staging.example.com',
  REHEARSAL_INVOICING_ORIGIN: 'https://invoice.staging.example.com',
  REHEARSAL_R2_PUBLIC_ORIGIN: 'https://media.staging.example.com',
  REHEARSAL_R2_ENDPOINT: `https://${'a'.repeat(32)}.r2.cloudflarestorage.com`,
  REHEARSAL_R2_BUCKET: 'staging-assets',
  R2_BUCKET_NAME: 'production-assets',
  REHEARSAL_VAPID_PUBLIC_KEY: 'fixture-public-vapid',
  REHEARSAL_POSTHOG_KEY: 'phc_fixture',
  REHEARSAL_POSTHOG_HOST: 'https://eu.i.posthog.com',
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('isolated rehearsal settings', () => {
  it('only reads rehearsal settings for an explicitly named stage', () => {
    expect(readRehearsalConfig('production', {})).toBeUndefined()
    expect(readRehearsalConfig('dev', {})).toBeUndefined()
    expect(() => readRehearsalConfig('rehearsal', inputs)).toThrow('named rehearsal-*')
    expect(() => readRehearsalConfig(stage, {})).toThrow('REHEARSAL_DOMAIN')
    expect(readRehearsalConfig(stage, inputs)).toMatchObject({
      web: { hostname: 'web.staging.example.com', origin: 'https://web.staging.example.com', cert },
      admin: { origin: 'https://admin.staging.example.com', cert },
      cookieDomain: '.staging.example.com',
      contactEmail: 'rehearsal@staging.example.com',
    })
  })

  it.each([
    ['REHEARSAL_DOMAIN', 'invoice-staging.theroyalglow.in'],
    ['REHEARSAL_DOMAIN', 'preview.theroyalglow.in'],
    ['REHEARSAL_CERTIFICATE_ARN', cert.replace('us-east-1', 'ap-southeast-1')],
    ['REHEARSAL_NEON_HOST', neonHost.replace('.', '-pooler.')],
    ['REHEARSAL_ABLY_APP_ID', inputs.PRODUCTION_ABLY_APP_ID],
    ['REHEARSAL_R2_BUCKET', inputs.R2_BUCKET_NAME],
    ['REHEARSAL_CMS_ORIGIN', 'https://cms.theroyalglow.in'],
    ['REHEARSAL_CMS_ORIGIN', invoiceStagingOrigin],
    ['REHEARSAL_INVOICING_ORIGIN', 'http://invoice.staging.example.com'],
    ['REHEARSAL_INVOICING_ORIGIN', 'https://invoice.theroyalglow.in'],
    ['REHEARSAL_INVOICING_ORIGIN', `${invoiceStagingOrigin}/v1/invoices`],
    ['REHEARSAL_INVOICING_ORIGIN', `${invoiceStagingOrigin}:8443`],
    ['REHEARSAL_R2_PUBLIC_ORIGIN', invoiceStagingOrigin],
    ['REHEARSAL_R2_PUBLIC_ORIGIN', 'https://media.staging.example.com/?token=fixture'],
  ])('rejects an invalid or production value for %s', (name, value) => {
    expect(() => readRehearsalConfig(stage, { ...inputs, [name]: value })).toThrow(name)
  })

  it('accepts the exact Cloudflare staging renderer origin for rehearsal', () => {
    expect(
      readRehearsalConfig(stage, {
        ...inputs,
        REHEARSAL_INVOICING_ORIGIN: `${invoiceStagingOrigin}/`,
      }),
    ).toMatchObject({ invoicingOrigin: invoiceStagingOrigin })
  })

  it('accepts standalone HTTPS origins for the invoice publishers', () => {
    const invoiceEventsOrigin = 'https://events.staging.example.com'
    const invoiceRosterOrigin = 'https://roster.staging.example.com'
    expect(
      readRehearsalConfig(stage, {
        ...inputs,
        REHEARSAL_INVOICE_EVENTS_ORIGIN: invoiceEventsOrigin,
        REHEARSAL_INVOICE_ROSTER_ORIGIN: invoiceRosterOrigin,
      }),
    ).toMatchObject({ invoiceEventsOrigin, invoiceRosterOrigin })
  })

  it.each(['REHEARSAL_INVOICE_EVENTS_ORIGIN', 'REHEARSAL_INVOICE_ROSTER_ORIGIN'])(
    'limits %s to an isolated HTTPS origin or the dedicated staging invoice Worker',
    (name) => {
      const invalidOrigins = [
        'https://invoice.theroyalglow.in',
        'https://other.invoice-staging.theroyalglow.in',
        'https://*.invoice-staging.theroyalglow.in',
        'http://invoice-staging.theroyalglow.in',
        `${invoiceStagingOrigin}:8443`,
        `${invoiceStagingOrigin}/internal/v1/invoice-events`,
        `${invoiceStagingOrigin}/unused/..`,
        'https://portal.staging.example.com/internal/v1/invoice-events',
      ]
      for (const origin of invalidOrigins) {
        expect(() => readRehearsalConfig(stage, { ...inputs, [name]: origin })).toThrow(name)
      }
    },
  )

  it('checks provider identities without returning secret values in errors', () => {
    const pooled = `postgresql://fixture:secret@${neonHost.replace('.', '-pooler.')}/test?sslmode=require`
    expect(rehearsalDatabaseUrl(pooled, neonHost, false)).toBe(pooled)
    expect(new URL(rehearsalDatabaseUrl(pooled, neonHost, true)).hostname).toBe(neonHost)
    expect(() =>
      rehearsalDatabaseUrl(pooled, neonHost.replace('rehearsal', 'other'), false),
    ).toThrow(/^The rehearsal database secret does not match REHEARSAL_NEON_HOST$/)
    expect(rehearsalAblyKey('staging-app.fixture:secret', 'staging-app')).toBe(
      'staging-app.fixture:secret',
    )
    expect(() => rehearsalAblyKey('production-app.fixture:secret', 'staging-app')).toThrow(
      /^The rehearsal Ably secret does not match REHEARSAL_ABLY_APP_ID$/,
    )
  })
})

it('uses independent rehearsal settings and preserves production domains and secrets', async () => {
  for (const [name, value] of Object.entries(inputs)) vi.stubEnv(name, value)
  const webSentryDsn = 'https://web-fixture@sentry.example.com/1'
  const adminSentryDsn = 'https://admin-fixture@sentry.example.com/2'
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', webSentryDsn)
  vi.stubEnv('NEXT_PUBLIC_ADMIN_SENTRY_DSN', adminSentryDsn)
  vi.stubEnv('DATABASE_URL_UNPOOLED', 'postgresql://production.invalid/db')
  vi.stubEnv('REHEARSAL_INVOICING_ORIGIN', invoiceStagingOrigin)
  vi.stubEnv('INVOICE_ROSTER_URL', 'https://invoice.theroyalglow.in/internal/v1/staff-roster')
  vi.stubEnv('INVOICE_ROSTER_SOURCE', 'production')
  vi.stubEnv('REHEARSAL_INVOICE_ROSTER_ORIGIN', `${invoiceStagingOrigin}/`)
  vi.stubEnv('INVOICE_EVENTS_URL', 'https://invoice.theroyalglow.in/internal/v1/invoice-events')
  vi.stubEnv('INVOICE_EVENTS_SOURCE', 'production')
  vi.stubEnv('REHEARSAL_INVOICE_EVENTS_ORIGIN', invoiceStagingOrigin)
  // A leftover cutover variable no longer reaches the app: the setting is per branch in Admin.
  vi.stubEnv('REHEARSAL_INVOICE_AUTOMATIC_EMAIL_BRANCH_ID', 'branch-fixture')

  const sites = new Map<string, unknown>()
  const secrets = new Set<string>()
  const alarms: string[] = []
  const subscriptions: unknown[] = []
  const dns = vi.fn(() => ({ fixture: 'production DNS' }))
  vi.stubGlobal('$config', (config: unknown) => config)
  vi.stubGlobal('$app', { stage })
  vi.stubGlobal('aws', {
    sns: {
      Topic: class {
        readonly arn = 'arn:aws:sns:ap-southeast-1:012345678901:fixture'
      },
      TopicSubscription: class {
        constructor(_name: string, args: unknown) {
          subscriptions.push(args)
        }
      },
    },
    cloudwatch: {
      MetricAlarm: class {
        constructor(_name: string, args: { name: string }) {
          alarms.push(args.name)
        }
      },
    },
  })
  vi.stubGlobal('sst', {
    Secret: class {
      readonly value: string | { apply: (convert: (input: string) => unknown) => unknown }

      constructor(name: string) {
        secrets.add(name)
        if (name === 'BetterAuthSecret' || name === 'RehearsalBetterAuthSecret') {
          this.value = new FixtureOutput(`synthetic-${name}`)
          return
        }

        const values: Record<string, string> = {
          RehearsalDatabaseUrl: `postgresql://fixture@${neonHost.replace('.', '-pooler.')}/test`,
          RehearsalAblyPrivateKey: 'staging-app.fixture:synthetic',
        }
        const value = values[name]
        this.value = value ? { apply: (convert) => convert(value) } : 'synthetic'
      }
    },
    cloudflare: { dns },
    aws: {
      Nextjs: class {
        readonly url = 'https://fixture.example.com'
        readonly nodes = {
          server: { apply: (read: (fn: { name: string }) => unknown) => read({ name: 'server' }) },
          revalidationQueue: {
            apply: (read: (queue: unknown) => unknown) =>
              read({ nodes: { queue: { name: 'revalidation' } } }),
          },
        }

        constructor(name: string, options: unknown) {
          sites.set(name, options)
        }
      },
    },
  })

  const { default: sstConfig } = await import('../../sst.config')
  expect(await sstConfig.app({ stage })).toMatchObject({
    providers: { aws: { region: 'ap-southeast-1' } },
  })
  await sstConfig.run?.()
  expect(dns).not.toHaveBeenCalled()
  expect(secrets.size).toBeGreaterThan(0)
  expect([...secrets].every((name) => name.startsWith('Rehearsal'))).toBe(true)
  expect(sites.get('Web')).toMatchObject({
    buildCommand: 'bun run open-next build',
    domain: { name: 'web.staging.example.com', dns: false, cert },
    environment: {
      BETTER_AUTH_URL: 'https://web.staging.example.com',
      COOKIE_DOMAIN: '.staging.example.com',
      NEXT_PUBLIC_ADMIN_URL: 'https://admin.staging.example.com',
      NEXT_PUBLIC_CMS_URL: inputs.REHEARSAL_CMS_ORIGIN,
      CONTACT_INBOX_EMAIL: 'rehearsal@staging.example.com',
      NEXT_PUBLIC_SENTRY_DSN: '',
      R2_BUCKET_NAME: 'staging-assets',
    },
  })
  expect(sites.get('Admin')).toMatchObject({
    buildCommand: 'bun run open-next build',
    domain: { name: 'admin.staging.example.com', dns: false, cert },
    environment: {
      BETTER_AUTH_URL: 'https://admin.staging.example.com',
      COOKIE_DOMAIN: '.staging.example.com',
      NEXT_PUBLIC_WEB_ORIGIN: 'https://web.staging.example.com',
      ABLY_PRIVATE_KEY: 'staging-app.fixture:synthetic',
      QSTASH_URL: inputs.REHEARSAL_QSTASH_URL,
      INVOICING_SERVICE_URL: invoiceStagingOrigin,
      NEXT_PUBLIC_ADMIN_SENTRY_DSN: '',
      INVOICE_PDF_ACCESS_CLIENT_ID: 'synthetic',
      INVOICE_PDF_ACCESS_CLIENT_SECRET: 'synthetic',
      INVOICE_ROSTER_URL: `${invoiceStagingOrigin}/internal/v1/staff-roster`,
      INVOICE_ROSTER_SOURCE: 'staging',
      INVOICE_ROSTER_SECRET: 'synthetic',
      INVOICE_EVENTS_URL: `${invoiceStagingOrigin}/internal/v1/invoice-events`,
      INVOICE_EVENTS_SOURCE: 'staging',
      INVOICE_EVENTS_SECRET: 'synthetic',
      INVOICE_EVENTS_ACCESS_CLIENT_ID: 'synthetic',
      INVOICE_EVENTS_ACCESS_CLIENT_SECRET: 'synthetic',
    },
  })
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_AUTOMATIC_EMAIL_BRANCH_ID')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_ROSTER_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_PDF_ACCESS_CLIENT_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_EVENTS_URL')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_EVENTS_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_AUTOMATIC_EMAIL_BRANCH_ID')
  // The admin runtime takes only the pooled URL, even when the deploy shell
  // has a direct one (#202).
  expect(sites.get('Admin')).not.toHaveProperty('environment.DATABASE_URL_UNPOOLED')
  expect(secrets).toContain('RehearsalInvoiceRosterSecret')
  expect(secrets).toContain('RehearsalInvoicePdfAccessClientId')
  expect(secrets).toContain('RehearsalInvoicePdfAccessClientSecret')
  expect(secrets).toContain('RehearsalInvoiceEventsSecret')
  expect(secrets).toContain('RehearsalInvoiceEventsAccessClientId')
  expect(secrets).toContain('RehearsalInvoiceEventsAccessClientSecret')
  // CloudWatch alarms are production-only (#197).
  expect(alarms).toEqual([])

  sites.clear()
  secrets.clear()
  vi.stubGlobal('$app', { stage: 'production' })
  vi.stubEnv('QSTASH_URL', 'https://qstash-us-east-1.upstash.io')
  vi.stubEnv('INVOICING_SERVICE_URL', 'https://invoice.theroyalglow.in')
  vi.stubEnv('ALARM_EMAIL', 'alerts@example.com')
  await sstConfig.run?.()
  expect(alarms.sort()).toEqual(
    [
      'rgss-web-server-errors',
      'rgss-web-server-throttles',
      'rgss-web-isr-revalidation-backlog',
      'rgss-admin-server-errors',
      'rgss-admin-server-throttles',
      'rgss-admin-isr-revalidation-backlog',
    ].sort(),
  )
  expect(subscriptions).toEqual([
    expect.objectContaining({ protocol: 'email', endpoint: 'alerts@example.com' }),
  ])
  vi.stubEnv('ALARM_EMAIL', undefined)
  expect(dns).toHaveBeenCalledOnce()
  expect(secrets).toContain('DatabaseUrl')
  expect(secrets).not.toContain('RehearsalDatabaseUrl')
  expect(sites.get('Web')).toMatchObject({
    domain: { name: 'theroyalglow.in', redirects: ['www.theroyalglow.in'] },
    environment: {
      BETTER_AUTH_URL: 'https://theroyalglow.in',
      R2_BUCKET_NAME: 'production-assets',
      QSTASH_URL: 'https://qstash-us-east-1.upstash.io',
      NEXT_PUBLIC_SENTRY_DSN: webSentryDsn,
    },
  })
  expect(sites.get('Admin')).toMatchObject({
    domain: { name: 'admin.theroyalglow.in' },
    environment: {
      BETTER_AUTH_URL: 'https://admin.theroyalglow.in',
      QSTASH_URL: 'https://qstash-us-east-1.upstash.io',
      INVOICE_ROSTER_URL: 'https://invoice.theroyalglow.in/internal/v1/staff-roster',
      INVOICING_SERVICE_URL: 'https://invoice.theroyalglow.in',
      NEXT_PUBLIC_ADMIN_SENTRY_DSN: adminSentryDsn,
      INVOICE_PDF_ACCESS_CLIENT_ID: 'synthetic',
      INVOICE_PDF_ACCESS_CLIENT_SECRET: 'synthetic',
      INVOICE_ROSTER_SOURCE: 'production',
      INVOICE_ROSTER_SECRET: 'synthetic',
      INVOICE_EVENTS_URL: 'https://invoice.theroyalglow.in/internal/v1/invoice-events',
      INVOICE_EVENTS_SOURCE: 'production',
      INVOICE_EVENTS_SECRET: 'synthetic',
      INVOICE_EVENTS_ACCESS_CLIENT_ID: 'synthetic',
      INVOICE_EVENTS_ACCESS_CLIENT_SECRET: 'synthetic',
    },
  })
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_ROSTER_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.NEXT_PUBLIC_ADMIN_SENTRY_DSN')
  expect(sites.get('Admin')).not.toHaveProperty('environment.NEXT_PUBLIC_SENTRY_DSN')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_PDF_ACCESS_CLIENT_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_EVENTS_SECRET')
  expect(secrets).toContain('InvoiceRosterSecret')
  expect(secrets).toContain('InvoicePdfAccessClientId')
  expect(secrets).toContain('InvoicePdfAccessClientSecret')
  expect(secrets).toContain('InvoiceEventsSecret')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_AUTOMATIC_EMAIL_BRANCH_ID')

  vi.stubGlobal('$app', { stage: 'dev' })
  sites.clear()
  secrets.clear()
  await sstConfig.run?.()
  expect(sites.get('Admin')).toHaveProperty('environment')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_ROSTER_URL')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_ROSTER_SOURCE')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_EVENTS_URL')
  expect([...secrets].filter((name) => /^Invoice(?:Roster|Events)/.test(name))).toEqual([])

  vi.stubGlobal('$app', { stage: 'production' })
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '')
  vi.stubEnv('NEXT_PUBLIC_ADMIN_SENTRY_DSN', undefined)
  vi.stubEnv('INVOICING_SERVICE_URL', 'https://renderer.example.test')
  vi.stubEnv('INVOICE_ROSTER_URL', undefined)
  vi.stubEnv('INVOICE_ROSTER_SOURCE', undefined)
  vi.stubEnv('INVOICE_EVENTS_URL', undefined)
  vi.stubEnv('INVOICE_EVENTS_SOURCE', undefined)
  secrets.clear()
  await sstConfig.run?.()
  expect(sites.get('Web')).not.toHaveProperty('environment.NEXT_PUBLIC_SENTRY_DSN')
  expect(sites.get('Admin')).not.toHaveProperty('environment.NEXT_PUBLIC_ADMIN_SENTRY_DSN')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_ROSTER_URL')
  expect(secrets).not.toContain('InvoiceRosterSecret')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_EVENTS_URL')
  expect(secrets).not.toContain('InvoiceEventsSecret')
  expect(sites.get('Admin')).toHaveProperty(
    'environment.INVOICING_SERVICE_URL',
    'https://renderer.example.test',
  )
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_PDF_ACCESS_CLIENT_SECRET')
  expect(secrets).not.toContain('InvoicePdfAccessClientSecret')

  vi.stubEnv('INVOICING_SERVICE_URL', invoiceStagingOrigin)
  await expect(sstConfig.run?.()).rejects.toThrow('INVOICING_SERVICE_URL')
  vi.stubEnv('INVOICING_SERVICE_URL', undefined)

  dns.mockClear()
  sites.clear()
  secrets.clear()
  for (const [publisher, path] of [
    ['ROSTER', '/internal/v1/staff-roster'],
    ['EVENTS', '/internal/v1/invoice-events'],
  ]) {
    const urlName = `INVOICE_${publisher}_URL`
    const sourceName = `INVOICE_${publisher}_SOURCE`
    const productionUrl = `https://invoice.theroyalglow.in${path}`
    const invalidPairs = [
      [productionUrl, undefined],
      [undefined, 'production'],
      [productionUrl, 'staging'],
      [`${invoiceStagingOrigin}${path}`, 'staging'],
      [`https://invoice.staging.example.com${path}`, 'production'],
    ] as const
    for (const [url, source] of invalidPairs) {
      vi.stubEnv(urlName, url)
      vi.stubEnv(sourceName, source)
      await expect(sstConfig.run?.()).rejects.toThrow(`${urlName} and ${sourceName}`)
    }
    vi.stubEnv(urlName, undefined)
    vi.stubEnv(sourceName, undefined)
  }
  expect(dns).not.toHaveBeenCalled()
  expect(sites.size).toBe(0)
  expect(secrets.size).toBe(0)

  vi.stubEnv('QSTASH_URL', 'https://provider.example.com')
  await expect(sstConfig.run?.()).rejects.toThrow('Upstash QStash HTTPS origin')
})
