/** Shared presentation of incomplete source views; these warnings never grant access. */
export function contextAvailabilityWarnings(check: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  if (check.resync_required === true)
    warnings.push('The shared context snapshot changed during this check; retry before editing.');
  if (check.source_context_access === 'withheld_by_authorization_check')
    warnings.push(
      'Some GitLab source context is withheld because its access check is missing or stale.',
    );
  if (
    ['withheld', 'unverified', 'updating', 'stale'].includes(String(check.source_context_freshness))
  )
    warnings.push(
      `GitLab context freshness is ${String(check.source_context_freshness)}; results may be incomplete or behind the repository.`,
    );
  if (check.shared_context_delivery === 'updating')
    warnings.push('Shared contract delivery is updating; results may be incomplete.');
  return warnings;
}
