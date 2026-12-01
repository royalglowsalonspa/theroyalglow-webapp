import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRehearsalConfig, rehearsalAblyKey, rehearsalDatabaseUrl } from './rehearsal-config'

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
  vi.stubEnv('DATABASE_URL_UNPOOLED', 'postgresql://production.invalid/db')
  vi.stubEnv('REHEARSAL_INVOICING_ORIGIN', invoiceStagingOrigin)
  vi.stubEnv('INVOICE_ROSTER_URL', 'https://invoice.theroyalglow.in/internal/v1/staff-roster')
  vi.stubEnv('INVOICE_ROSTER_SOURCE', 'production')
  vi.stubEnv('REHEARSAL_INVOICE_ROSTER_ORIGIN', `${invoiceStagingOrigin}/`)
  vi.stubEnv('INVOICE_EVENTS_URL', 'https://invoice.theroyalglow.in/internal/v1/invoice-events')
  vi.stubEnv('INVOICE_EVENTS_SOURCE', 'production')
  vi.stubEnv('REHEARSAL_INVOICE_EVENTS_ORIGIN', invoiceStagingOrigin)
  vi.stubEnv('REHEARSAL_INVOICE_AUTOMATIC_EMAIL_BRANCH_ID', 'branch-fixture')
  vi.stubEnv('REHEARSAL_INVOICE_AUTOMATIC_EMAIL_START_AT', '2026-11-30T18:30:00Z')

  const sites = new Map<string, unknown>()
  const secrets = new Set<string>()
  const dns = vi.fn(() => ({ fixture: 'production DNS' }))
  vi.stubGlobal('$config', (config: unknown) => config)
  vi.stubGlobal('$app', { stage })
  vi.stubGlobal('$output', (value: unknown) => ({
    apply: (convert: (input: unknown) => unknown) => convert(value),
  }))
  vi.stubGlobal('$interpolate', (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${part}${values[index] ?? ''}`, ''),
  )
  vi.stubGlobal('sst', {
    Secret: class {
      readonly value: string | { apply: (convert: (input: string) => unknown) => unknown }

      constructor(name: string) {
        secrets.add(name)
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
        readonly nodes: unknown

        constructor(name: string, options: unknown) {
          sites.set(name, options)
          this.nodes = {
            server: { nodes: { function: { name: `${name}-server` } } },
            revalidationQueue: { nodes: { queue: { name: `${name}-revalidation.fifo` } } },
          }
        }
      },
    },
  })
  const alarms = new Map<string, Record<string, unknown>>()
  const subscriptions: unknown[] = []
  const alertTopic = 'arn:aws:sns:ap-southeast-1:012345678901:rgss-production-alerts'
  vi.stubGlobal('aws', {
    sns: {
      Topic: class {
        readonly arn = alertTopic
      },
      TopicSubscription: class {
        constructor(_name: string, args: unknown) {
          subscriptions.push(args)
        }
      },
    },
    cloudwatch: {
      MetricAlarm: class {
        constructor(name: string, args: Record<string, unknown>) {
          alarms.set(name, args)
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
    domain: { name: 'web.staging.example.com', dns: false, cert },
    environment: {
      BETTER_AUTH_URL: 'https://web.staging.example.com',
      COOKIE_DOMAIN: '.staging.example.com',
      NEXT_PUBLIC_ADMIN_URL: 'https://admin.staging.example.com',
      NEXT_PUBLIC_CMS_URL: inputs.REHEARSAL_CMS_ORIGIN,
      CONTACT_INBOX_EMAIL: 'rehearsal@staging.example.com',
      R2_BUCKET_NAME: 'staging-assets',
    },
  })
  expect(sites.get('Admin')).toMatchObject({
    domain: { name: 'admin.staging.example.com', dns: false, cert },
    environment: {
      BETTER_AUTH_URL: 'https://admin.staging.example.com',
      COOKIE_DOMAIN: '.staging.example.com',
      NEXT_PUBLIC_WEB_ORIGIN: 'https://web.staging.example.com',
      ABLY_PRIVATE_KEY: 'staging-app.fixture:synthetic',
      QSTASH_URL: inputs.REHEARSAL_QSTASH_URL,
      INVOICING_SERVICE_URL: invoiceStagingOrigin,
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
      INVOICE_AUTOMATIC_EMAIL_BRANCH_ID: 'branch-fixture',
      INVOICE_AUTOMATIC_EMAIL_START_AT: '2026-11-30T18:30:00Z',
    },
  })
  // The admin runtime uses the pooled URL only; a CI direct URL never reaches it (#202).
  expect(sites.get('Admin')).not.toHaveProperty('environment.DATABASE_URL_UNPOOLED')
  // Both distributions overwrite the viewer address and the edge token the apps check (#191).
  const edgeToken = createHmac('sha256', 'synthetic').update('rgss/edge-viewer/v1').digest('hex')
  for (const name of ['Web', 'Admin']) {
    expect(sites.get(name)).toHaveProperty('environment.EDGE_VIEWER_TOKEN', edgeToken)
    expect(sites.get(name)).toHaveProperty(
      'edge.viewerRequest.injection',
      `event.request.headers['x-rgss-viewer-ip'] = { value: event.viewer.ip };\nevent.request.headers['x-rgss-edge-token'] = { value: '${edgeToken}' };`,
    )
  }
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_ROSTER_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_PDF_ACCESS_CLIENT_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_EVENTS_URL')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_EVENTS_SECRET')
  expect(sites.get('Web')).not.toHaveProperty('environment.INVOICE_AUTOMATIC_EMAIL_BRANCH_ID')
  expect(secrets).toContain('RehearsalInvoiceRosterSecret')
  expect(secrets).toContain('RehearsalInvoicePdfAccessClientId')
  expect(secrets).toContain('RehearsalInvoicePdfAccessClientSecret')
  expect(secrets).toContain('RehearsalInvoiceEventsSecret')
  expect(secrets).toContain('RehearsalInvoiceEventsAccessClientId')
  expect(secrets).toContain('RehearsalInvoiceEventsAccessClientSecret')

  // Alarms are production-only (#197).
  expect(alarms.size).toBe(0)
  expect(subscriptions).toEqual([])

  sites.clear()
  secrets.clear()
  vi.stubGlobal('$app', { stage: 'production' })
  vi.stubEnv('QSTASH_URL', 'https://qstash-us-east-1.upstash.io')
  vi.stubEnv('INVOICING_SERVICE_URL', 'https://invoice.theroyalglow.in')
  await sstConfig.run?.()
  expect(dns).toHaveBeenCalledOnce()
  expect([...alarms.keys()].sort()).toEqual(
    ['Web', 'Admin']
      .flatMap((app) =>
        ['ServerErrors', 'ServerThrottles', 'ServerSlow', 'RevalidationBacklog'].map(
          (alarm) => `${app}${alarm}`,
        ),
      )
      .sort(),
  )
  expect(alarms.get('WebServerErrors')).toMatchObject({
    name: 'rgss-production-web-server-errors',
    namespace: 'AWS/Lambda',
    metricName: 'Errors',
    dimensions: { FunctionName: 'Web-server' },
    threshold: 5,
    alarmActions: [alertTopic],
    okActions: [alertTopic],
  })
  expect(alarms.get('AdminServerSlow')).toMatchObject({
    dimensions: { FunctionName: 'Admin-server' },
    extendedStatistic: 'p95',
    threshold: 5000,
    evaluationPeriods: 2,
  })
  expect(alarms.get('AdminRevalidationBacklog')).toMatchObject({
    namespace: 'AWS/SQS',
    metricName: 'ApproximateAgeOfOldestMessage',
    dimensions: { QueueName: 'Admin-revalidation.fifo' },
    threshold: 900,
  })
  expect(subscriptions).toEqual([
    { topic: alertTopic, protocol: 'email', endpoint: 'katbose.dev@gmail.com' },
  ])
  expect(secrets).toContain('DatabaseUrl')
  expect(secrets).not.toContain('RehearsalDatabaseUrl')
  expect(sites.get('Web')).toMatchObject({
    domain: { name: 'theroyalglow.in', redirects: ['www.theroyalglow.in'] },
    environment: {
      BETTER_AUTH_URL: 'https://theroyalglow.in',
      R2_BUCKET_NAME: 'production-assets',
      QSTASH_URL: 'https://qstash-us-east-1.upstash.io',
    },
  })
  expect(sites.get('Admin')).toMatchObject({
    domain: { name: 'admin.theroyalglow.in' },
    environment: {
      BETTER_AUTH_URL: 'https://admin.theroyalglow.in',
      QSTASH_URL: 'https://qstash-us-east-1.upstash.io',
      INVOICE_ROSTER_URL: 'https://invoice.theroyalglow.in/internal/v1/staff-roster',
      INVOICING_SERVICE_URL: 'https://invoice.theroyalglow.in',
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
  alarms.clear()
  await sstConfig.run?.()
  expect(alarms.size).toBe(0)
  expect(sites.get('Admin')).toHaveProperty('environment')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_ROSTER_URL')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_ROSTER_SOURCE')
  expect(sites.get('Admin')).not.toHaveProperty('environment.INVOICE_EVENTS_URL')
  expect([...secrets].filter((name) => /^Invoice(?:Roster|Events)/.test(name))).toEqual([])

  vi.stubGlobal('$app', { stage: 'production' })
  vi.stubEnv('INVOICING_SERVICE_URL', 'https://renderer.example.test')
  vi.stubEnv('INVOICE_ROSTER_URL', undefined)
  vi.stubEnv('INVOICE_ROSTER_SOURCE', undefined)
  vi.stubEnv('INVOICE_EVENTS_URL', undefined)
  vi.stubEnv('INVOICE_EVENTS_SOURCE', undefined)
  secrets.clear()
  await sstConfig.run?.()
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
