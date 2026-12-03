export const sessionRelations = {
  'worker.source.title': 'Source',
  'worker.source.session': 'Session',
  'worker.source.host': 'Host',
  'worker.source.resolution': 'Resolution',
  'worker.source.archive': 'Archive',
  'worker.source.delegations': 'Delegations',
  'worker.source.availability': 'Availability',
  'worker.source.availabilityPair': 'source {source} · target {target}',
  'worker.source.availability.reachable': 'reachable',
  'worker.source.availability.archived': 'archived',
  'worker.source.availability.offline': 'offline',
  'worker.source.availability.unavailable': 'unavailable',
  'worker.source.availability.unknown': 'unknown',
  'worker.source.resolution.bound': 'bound',
  'worker.source.resolution.delegation': 'delegation',
  'worker.source.resolution.fork': 'fork',
  'worker.source.resolution.unbound': 'unbound',
  'worker.source.resolution.invalid': 'invalid',
  'worker.source.archived': 'archived ({count} ancestors)',
  'worker.source.active': 'active',
  'worker.source.archivedTarget': 'queried session archived ({count} ancestors)',
  'worker.source.activeTarget': 'queried session active',
  'worker.source.archiveUnresolved': 'archive origin unresolved',
  'worker.source.none': 'Not linked',
  'worker.source.open': 'Open source session',
  'worker.source.reason.archived':
    'Navigation stays closed because the source is archived; it will not be opened or refreshed.',
  'worker.source.reason.offline':
    'Navigation stays closed while the source Host is offline; it will not be woken.',
  'worker.source.reason.unavailable':
    'Source availability is not confirmed, so navigation stays closed.',
  'worker.source.reason.unknown':
    'Source reachability is unknown, so navigation stays closed.',
  'worker.source.reason.unbound': 'This session has no bound source session.',
  'worker.source.reason.invalid':
    'The stored source identity is invalid, so it cannot be opened.',
  'worker.source.reason.noNavigator':
    'Source navigation is unavailable in this view.',
  'worker.source.loading': 'Loading source relation...',
  'worker.source.error': 'Could not load the source relation',
  'worker.source.delegationCount': '{count} delegations',
} as const;
