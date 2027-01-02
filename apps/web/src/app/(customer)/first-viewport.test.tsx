/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 05-12-2026 & Updated - 05-12-2026
 *
 * Project      : theroyalglow-webapp
 * Module Name  : first viewport (server render test)
 * Scope        : Customer Pages — homepage hero, /about, /faq, /offers
 *
 * Description  : The content a visitor sees first on these pages must be
 *                visible in the server HTML. A scroll Reveal or a motion
 *                entrance renders it at opacity 0 until the client JavaScript
 *                hydrates, which held Largest Contentful Paint back by seconds
 *                on mobile (#338).
 *
 * Tech Stack   : Vitest, react-dom/server
 * Layer        : Testing (Presentation)
 *
 * Notes        :
 * - renderToStaticMarkup runs no effect and no animation, as for a visitor
 *   whose scripts haven't loaded yet.
 * - Reveal is replaced by a marker element, so a Reveal around first-viewport
 *   content fails here whatever motion itself would render.
 ************************************************************/

import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Offer, ResolvedMedia } from '@/lib/cms/types'

const cms = vi.hoisted(() => ({
  getActiveOffers: vi.fn(),
  getTeamMembers: vi.fn(),
  resolveFaqs: vi.fn(),
}))

vi.mock('@/lib/cms/client', () => ({
  getActiveOffers: cms.getActiveOffers,
  getTeamMembers: cms.getTeamMembers,
}))
vi.mock('@/lib/cms/faqs', () => ({ resolveFaqs: cms.resolveFaqs }))
vi.mock('@/components/ui/motion/reveal', async () => {
  const { createElement } = await import('react')
  const Marker = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', { 'data-reveal': '' }, children)
  return { Reveal: Marker, RevealGroup: Marker, RevealItem: Marker }
})

import { HeroSection } from './_components/HeroSection'
import AboutPage from './about/page'
import FAQPage from './faq/page'
import OffersPage from './offers/page'

/** An inline `opacity: 0` (not 0.5), as motion renders a hidden initial state. */
const HIDDEN = /opacity:\s*0(?![.\d])/

const IMAGE: ResolvedMedia = {
  url: 'https://media.theroyalglow.in/cms/offer.webp',
  alt: 'Offer',
  width: 1200,
  height: 800,
}

function offer(id: string, title: string): Offer {
  return {
    id,
    title,
    description: 'A seasonal treatment.',
    discountLabel: '20% off',
    image: { ...IMAGE, alt: title },
    ctaLabel: 'Book now',
    ctaHref: '/?book=1',
    category: 'all',
    validUntil: null,
  }
}

function html(element: ReactElement): string {
  return renderToStaticMarkup(element)
}

/** The markup up to the end of the first `<section>`, the page's first viewport. */
function firstSection(markup: string): string {
  const end = markup.indexOf('</section>')
  expect(end, 'the page renders a section').toBeGreaterThan(-1)
  return markup.slice(0, end + '</section>'.length)
}

beforeEach(() => {
  cms.getActiveOffers.mockResolvedValue([
    offer('o1', 'Bridal glow package'),
    offer('o2', 'Weekday spa ritual'),
  ])
  cms.getTeamMembers.mockResolvedValue([])
  cms.resolveFaqs.mockResolvedValue([
    { question: 'Do I need to book ahead?', answer: 'Walk-ins are welcome.' },
  ])
})

describe('first viewport renders visible before hydration', () => {
  it('homepage hero: headline and image, with a CMS banner and with the fallback', () => {
    for (const markup of [html(<HeroSection image={IMAGE} />), html(<HeroSection />)]) {
      expect(markup).toContain('id="hero-heading"')
      expect(markup).toContain('fetchPriority="high"')
      expect(markup).not.toMatch(HIDDEN)
    }
  })

  it('/about: the story card', async () => {
    const hero = firstSection(html(await AboutPage()))
    expect(hero).toContain('Our Story')
    expect(hero).not.toContain('data-reveal')
    expect(hero).not.toMatch(HIDDEN)
  })

  it('/faq: the heading and its introduction', async () => {
    const heading = firstSection(html(await FAQPage()))
    expect(heading).toContain('Frequently Asked Questions')
    expect(heading).not.toContain('data-reveal')
    expect(heading).not.toMatch(HIDDEN)
  })

  it('/offers: the heading and the offer cards, which start in the first viewport', async () => {
    const page = html(await OffersPage({ searchParams: Promise.resolve({}) }))
    expect(page).toContain('Special Offers')
    expect(page).toContain('Bridal glow package')
    expect(page).toContain('Weekday spa ritual')
    expect(page).not.toContain('data-reveal')
    expect(page).not.toMatch(HIDDEN)
  })
})
