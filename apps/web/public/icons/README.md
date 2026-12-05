# Icon & OG Asset Manifest — Royal Glow Salon & Spa

Status of the brand raster assets and where each one lives.

## PWA manifest icons — PRESENT ✅

Referenced by `apps/web/src/app/manifest.ts` (served from the site root).

| File | Size | Format | Purpose |
|------|------|--------|---------|
| `icons/icon-192.png` | 192×192 | PNG | PWA manifest icon (`any maskable`) |
| `icons/icon-512.png` | 512×512 | PNG | PWA manifest icon (`any maskable`) |

## Browser / tab / iOS icons — PRESENT ✅ (Next.js app/ convention)

These live in `apps/web/src/app/` and are auto-emitted by Next.js 16 metadata
file conventions — no manual `<link>` wiring required:

| File | Emits |
|------|-------|
| `app/favicon.ico` | `<link rel="icon">` (legacy/tab) |
| `app/icon1.png` | `<link rel="icon" type="image/png">` |
| `app/apple-icon.png` | `<link rel="apple-touch-icon">` |

## Social share (OpenGraph) image — PRESENT ✅

| File | Path | Size | Used by |
|------|------|------|---------|
| `og-default.jpg` | `apps/web/public/og-default.jpg` | 1200×630 | Default OG/Twitter image — set on the root layout (`app/layout.tsx`) and as the `buildMetadata()` default (`src/lib/seo/metadata.ts`). Pages may override per-page. |

## Brand colours (for artwork)

- Cocoa dark `#1a0f0a` — theme colour
- Canvas white `#ffffff` — manifest background colour
- Royal gold `#f4e09b` / Deep gold `#c8a961` — accent

## Notes

- The OG image should be 1.91:1 (1200×630) for correct rendering on Facebook,
  WhatsApp, X, and LinkedIn.
- There is no SVG tab icon. The former `app/icon0.svg` (2.2 MB) held no vector
  shapes, only an embedded PNG, and browsers that support SVG icons downloaded
  it on every first visit (#338). Add one back only as a real, small vector.
- `public/logo.png` is 1024×1024 (1.6 MB) for the JSON-LD `logo`. Show it
  through `next/image` at its display size, never as a plain `<img>`.
