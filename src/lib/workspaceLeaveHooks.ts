type LeaveHook = (workspaceId: string) => Promise<void> | void

// Editors save typed text first; sync then pushes it and drains its queue.
export type LeavePhase = 'editor' | 'sync'

const leaveHooks: Record<LeavePhase, Set<LeaveHook>> = { editor: new Set(), sync: new Set() }

// A switch waits for each writer to finish work for the notebook being left.
export const registerWorkspaceLeaveHook = (hook: LeaveHook, phase: LeavePhase = 'editor') => {
  leaveHooks[phase].add(hook)
  return () => { leaveHooks[phase].delete(hook) }
}

export const runWorkspaceLeaveHooks = async (workspaceId: string) => {
  for (const phase of ['editor', 'sync'] as const) {
    for (const hook of [...leaveHooks[phase]]) await hook(workspaceId)
  }
}
