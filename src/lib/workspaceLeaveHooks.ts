type LeaveHook = (workspaceId: string) => Promise<void> | void

const leaveHooks = new Set<LeaveHook>()

// Timeline save queues, sync queues and other writers register here; a switch
// waits for each one to finish work for the notebook being left.
export const registerWorkspaceLeaveHook = (hook: LeaveHook) => {
  leaveHooks.add(hook)
  return () => { leaveHooks.delete(hook) }
}

export const runWorkspaceLeaveHooks = async (workspaceId: string) => {
  for (const hook of [...leaveHooks]) await hook(workspaceId)
}
