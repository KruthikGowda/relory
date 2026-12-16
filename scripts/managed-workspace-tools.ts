// Only verified, bundled code may inspect the workspace or screen proposals.
export { managedMemoryHook, rememberProject, withRepositoryPaths } from './managed-memory.js';
export { normalizeManagedRepository, managedWorkspace } from './workspace-remote.js';
export {
  workspaceChoice,
  workspaceConsentIdentity,
  resetWorkspaceConsent,
} from './workspace-consent.js';
export { assertSafe } from '../packages/security/src/index.js';
