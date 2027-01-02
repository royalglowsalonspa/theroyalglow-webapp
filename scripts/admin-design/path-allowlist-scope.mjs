const REDESIGN_SPEC = '.kiro/specs/admin-portal-redesign/'
const REDESIGN_REF = /(?:^|[/-])admin-(?:(?:portal-)?redesign|design-system)(?:$|[/-])/
const FEATURE_REF = /^(?:feat|codex)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/

/** Only shipped admin UI can imply an otherwise undeclared redesign. */
export function isAdminPresentationSource(path) {
  if (path.startsWith('apps/admin/src/app/api/')) return false
  if (/\.(?:test|spec)\.[^/]+$/.test(path) || path.includes('/__tests__/')) return false
  return (
    path.startsWith('apps/admin/src/components/') ||
    path.startsWith('apps/admin/src/app/') ||
    path.startsWith('apps/admin/src/lib/admin/') ||
    path.startsWith('apps/admin/app/') ||
    path.startsWith('apps/admin/components/')
  )
}

/** Preserve the strict boundary unless a pull request declares a matching feature spec. */
export function classifyAdminChange(headRef, changedFiles, isPresent) {
  const ref = headRef ?? ''
  if (REDESIGN_REF.test(ref) || changedFiles.some((p) => p.startsWith(REDESIGN_SPEC))) {
    return 'redesign'
  }

  const match = FEATURE_REF.exec(ref)
  if (!match) return 'unspecified'
  const specRoot = `.kiro/specs/${match[1]}`
  const documented = ['requirements.md', 'design.md'].every((name) => {
    const path = `${specRoot}/${name}`
    return changedFiles.includes(path) && isPresent(path)
  })
  return documented ? 'feature' : 'unspecified'
}
