/************************************************************
 * Author       : KATABATHUNI BOSE
 * Project      : theroyalglow-webapp
 * Module Name  : business/auth/index
 * Scope        : Business Logic (pure)
 *
 * Description  : Barrel export for pure auth-config helpers shared by apps/web
 *                and apps/admin: cross-subdomain cookies, the viewer address
 *                the edge vouches for, and Better Auth's rate limit.
 *
 * Tech Stack   : TypeScript
 * Layer        : Business Logic
 *
 * Notes        : Pure — no I/O, no framework deps.
 ************************************************************/
export {
  AUTH_RATE_LIMIT,
  type AuthRateLimitDecision,
  type AuthRateLimitRule,
  createAuthRateLimitStorage,
  type SharedLimit,
} from './auth-rate-limit'
export {
  buildCrossSubdomainAdvanced,
  type CrossSubdomainAdvanced,
  resolveCookieDomain,
  SHARED_COOKIE_DOMAIN,
} from './cookie-domain'
export {
  EDGE_TOKEN_HEADER,
  EDGE_TOKEN_LABEL,
  isViewerAddress,
  VIEWER_ADDRESS_HEADER,
  verifiedViewerAddress,
  viewerRateLimitKey,
  withVerifiedViewer,
} from './viewer-address'
