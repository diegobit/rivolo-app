import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AgentAccessRequestError,
  commitAgentAccessSetup,
  disableAgentAccess as disableAgentAccessRequest,
  enableAgentAccess as enableAgentAccessRequest,
  getAgentAccessStatus,
  stageAgentAccessWorkspace,
  startAgentAccessSetup,
  type AgentAccessEnableTarget,
  type AgentAccessStatus,
  type AgentAccessViewState,
  type AgentAccessWorkspaceDescriptor,
} from '../../lib/agentAccess'
import type { SyncProviderId } from '../../lib/syncState'
import { retireAgentAccessWorkspaceMarker } from '../../lib/workspaceAgentAccess'

export type AgentAccessSafetyResult =
  | 'completed'
  | 'cancelled'
  | 'status-unknown'
  | 'disable-failed'

export type AgentAccessSetupSelection = {
  workspaceKey: string
  workspaceLabel: string
  displayOrder: number
  workspaceId: string
  target: AgentAccessEnableTarget
  provider: SyncProviderId
}

export type AgentAccessSetupFailure = {
  requestedWorkspaceKeys: string[]
  workspaceKey: string | null
  workspaceLabel: string | null
  provider: SyncProviderId | null
  message: string
  needsReconnect: boolean
}

export const agentAccessDisableWarning = (actionDescription: string) =>
  `${actionDescription}. Existing agent access tokens will be revoked and must be recreated; connected agents must reconnect. Continue?`

export const agentAccessRemoveNotebookWarning = (
  workspaceLabel: string,
  remainingLabel: string,
  actionDescription?: string,
) =>
  actionDescription
    ? `${actionDescription} and remove ${workspaceLabel} from Agent access. Connected agents will lose access to ${workspaceLabel}; ${remainingLabel} stays enabled. Continue?`
    : `Remove ${workspaceLabel} from Agent access? Connected agents will lose access to ${workspaceLabel}; ${remainingLabel} stays enabled. Continue?`

export const runConfirmedAgentAccessDisable = async ({
  confirmDisable,
  disable,
}: {
  confirmDisable: (message: string) => boolean
  disable: () => Promise<boolean>
}) => {
  if (!confirmDisable(agentAccessDisableWarning('Disabling Agent access'))) return false
  return disable()
}

export const runWithAgentAccessSafety = async ({
  statusKnown,
  enabled,
  confirmDisable,
  disable,
  action,
}: {
  statusKnown: boolean
  enabled: boolean
  confirmDisable: () => boolean
  disable: () => Promise<boolean>
  action: () => Promise<void>
}): Promise<AgentAccessSafetyResult> => {
  if (!statusKnown) return 'status-unknown'
  if (enabled) {
    if (!confirmDisable()) return 'cancelled'
    if (!(await disable())) return 'disable-failed'
  }
  await action()
  return 'completed'
}

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback

const isReconnectError = (error: unknown) =>
  error instanceof AgentAccessRequestError &&
  (error.status === 401 ||
    error.code === 'AUTH_REQUIRED' ||
    error.code === 'AUTH_RECONNECT')

const statusToView = (
  status: AgentAccessStatus,
  message: string | null = null,
): AgentAccessViewState => {
  if (!status.enabled) {
    return { state: 'disabled', profile: null, connectionId: null, members: [], message }
  }
  if (status.mode === 'connection' && status.members.length > 0) {
    retireAgentAccessWorkspaceMarker()
    return {
      state: 'enabled',
      mode: 'connection',
      connectionId: status.connectionId,
      members: status.members,
      profile: status.profile ?? status.members[0].profile,
      message,
    }
  }
  if ('profile' in status && status.profile) {
    return {
      state: 'enabled',
      mode: 'profile',
      connectionId: null,
      members: [],
      profile: status.profile,
      message,
    }
  }
  return { state: 'disabled', profile: null, connectionId: null, members: [], message }
}

const enabledMessage = (members: Array<{ workspaceLabel: string }>) => {
  if (members.length === 2) {
    return `Agent access enabled for ${members[0].workspaceLabel} and ${members[1].workspaceLabel}.`
  }
  return `Agent access enabled for ${members[0]?.workspaceLabel ?? 'this notebook'}.`
}

export type AgentAccessExclusiveOperations = {
  getView: () => AgentAccessViewState
  load: () => Promise<AgentAccessViewState>
  enable: (target: AgentAccessEnableTarget, workspaceId?: string) => Promise<boolean>
  enableWorkspaces: (selections: AgentAccessSetupSelection[]) => Promise<boolean>
  disable: () => Promise<boolean>
  disableWorkspace: (workspaceKey: string, workspaceLabel?: string) => Promise<boolean>
}

export const useAgentAccess = (online: boolean) => {
  const initialView: AgentAccessViewState = {
    state: 'loading',
    profile: null,
    connectionId: null,
    members: [],
    message: null,
  }
  const [view, setView] = useState<AgentAccessViewState>(initialView)
  const viewRef = useRef<AgentAccessViewState>(initialView)
  const [busy, setBusy] = useState(false)
  const [setupFailure, setSetupFailure] = useState<AgentAccessSetupFailure | null>(null)
  const operationQueue = useRef<Promise<void>>(Promise.resolve())

  const setViewState = useCallback((next: AgentAccessViewState) => {
    viewRef.current = next
    setView(next)
  }, [])

  const enqueue = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const run = operationQueue.current.then(operation, operation)
    operationQueue.current = run.then(() => undefined, () => undefined)
    return run
  }, [])

  const loadRaw = useCallback(async (): Promise<AgentAccessViewState> => {
    if (!online) {
      const current = viewRef.current
      const next: AgentAccessViewState =
        current.state === 'enabled' || current.state === 'disabled'
          ? { ...current, message: 'Go online to refresh Agent access.' }
          : {
              state: 'error',
              profile: null,
              connectionId: null,
              members: [],
              message: 'Go online to check Agent access.',
            }
      setViewState(next)
      return next
    }
    setViewState({ state: 'loading', profile: null, connectionId: null, members: [], message: null })
    try {
      const status = await getAgentAccessStatus()
      const next = statusToView(status)
      setSetupFailure(null)
      setViewState(next)
      return next
    } catch (error) {
      const next: AgentAccessViewState = {
        state: 'error',
        profile: null,
        connectionId: null,
        members: [],
        message: errorMessage(error, 'Agent access status could not be loaded.'),
      }
      setViewState(next)
      return next
    }
  }, [online, setViewState])

  const enableRaw = useCallback(async (target: AgentAccessEnableTarget, workspaceId?: string) => {
    if (!online) {
      setViewState({
        state: 'error',
        profile: null,
        connectionId: null,
        members: [],
        message: 'Go online to enable Agent access.',
      })
      return false
    }
    setBusy(true)
    setSetupFailure(null)
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      const status = await enableAgentAccessRequest(target, timeZone, workspaceId)
      setViewState(statusToView(status, 'Agent access enabled.'))
      return true
    } catch (error) {
      setViewState({
        state: 'error',
        profile: null,
        connectionId: null,
        members: [],
        message: errorMessage(error, 'Agent access could not be enabled.'),
      })
      return false
    } finally {
      setBusy(false)
    }
  }, [online, setViewState])

  const enableWorkspacesRaw = useCallback(async (selections: AgentAccessSetupSelection[]) => {
    if (!selections.length) return false
    const requestedWorkspaceKeys = selections.map((item) => item.workspaceKey)
    if (!online) {
      setSetupFailure({
        requestedWorkspaceKeys,
        workspaceKey: null,
        workspaceLabel: null,
        provider: null,
        message: 'Go online to enable Agent access.',
        needsReconnect: false,
      })
      return false
    }
    setBusy(true)
    setSetupFailure(null)
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      const descriptors: AgentAccessWorkspaceDescriptor[] = selections.map((selection) => ({
        workspaceKey: selection.workspaceKey,
        workspaceLabel: selection.workspaceLabel,
        displayOrder: selection.displayOrder,
      }))
      const started = await startAgentAccessSetup(descriptors)
      for (const selection of selections) {
        try {
          await stageAgentAccessWorkspace({
            transactionId: started.transactionId,
            workspace: {
              workspaceKey: selection.workspaceKey,
              workspaceLabel: selection.workspaceLabel,
              displayOrder: selection.displayOrder,
            },
            workspaceId: selection.workspaceId,
            target: selection.target,
            timeZone,
          })
        } catch (error) {
          setSetupFailure({
            requestedWorkspaceKeys,
            workspaceKey: selection.workspaceKey,
            workspaceLabel: selection.workspaceLabel,
            provider: selection.provider,
            message: errorMessage(error, 'Notebook verification failed.'),
            needsReconnect: isReconnectError(error),
          })
          return false
        }
      }
      const committed = await commitAgentAccessSetup(started.transactionId)
      setViewState(statusToView(committed, enabledMessage(committed.members)))
      return true
    } catch (error) {
      setSetupFailure({
        requestedWorkspaceKeys,
        workspaceKey: null,
        workspaceLabel: null,
        provider: null,
        message: errorMessage(error, 'Agent access could not be enabled.'),
        needsReconnect: false,
      })
      return false
    } finally {
      setBusy(false)
    }
  }, [online, setViewState])

  const disableAllRaw = useCallback(async () => {
    if (viewRef.current.state === 'disabled') return true
    if (!online) {
      const current = viewRef.current
      const next: AgentAccessViewState = current.state === 'enabled'
        ? { ...current, message: 'Go online to disable Agent access.' }
        : {
            state: 'error',
            profile: null,
            connectionId: null,
            members: [],
            message: 'Go online to disable Agent access.',
          }
      setViewState(next)
      return false
    }
    setBusy(true)
    setSetupFailure(null)
    try {
      await disableAgentAccessRequest()
      retireAgentAccessWorkspaceMarker()
      setViewState({
        state: 'disabled',
        profile: null,
        connectionId: null,
        members: [],
        message: 'Agent access disabled.',
      })
      return true
    } catch (error) {
      const message = errorMessage(error, 'Agent access could not be disabled.')
      const current = viewRef.current
      setViewState(current.state === 'enabled'
        ? { ...current, message }
        : { state: 'error', profile: null, connectionId: null, members: [], message })
      return false
    } finally {
      setBusy(false)
    }
  }, [online, setViewState])

  const disableWorkspaceRaw = useCallback(async (workspaceKey: string, workspaceLabel?: string) => {
    if (viewRef.current.state === 'disabled') return true
    if (!online) {
      const current = viewRef.current
      const next: AgentAccessViewState = current.state === 'enabled'
        ? { ...current, message: 'Go online to update Agent access.' }
        : {
            state: 'error',
            profile: null,
            connectionId: null,
            members: [],
            message: 'Go online to update Agent access.',
          }
      setViewState(next)
      return false
    }
    const currentLabel =
      workspaceLabel ??
      viewRef.current.members?.find((member) => member.workspaceKey === workspaceKey)?.workspaceLabel ??
      null
    setBusy(true)
    setSetupFailure(null)
    try {
      const next = await disableAgentAccessRequest({ workspaceKey })
      setViewState(
        statusToView(
          next,
          next.enabled
            ? `${currentLabel ?? 'Notebook'} removed from Agent access.`
            : 'Agent access disabled.',
        ),
      )
      return true
    } catch (error) {
      const message = errorMessage(error, 'Agent access could not be updated.')
      const current = viewRef.current
      setViewState(current.state === 'enabled'
        ? { ...current, message }
        : { state: 'error', profile: null, connectionId: null, members: [], message })
      return false
    } finally {
      setBusy(false)
    }
  }, [online, setViewState])

  const load = useCallback(async (): Promise<void> => {
    await enqueue(loadRaw)
  }, [enqueue, loadRaw])
  const enable = useCallback(
    (target: AgentAccessEnableTarget, workspaceId?: string) =>
      enqueue(() => enableRaw(target, workspaceId)),
    [enqueue, enableRaw],
  )
  const enableWorkspaces = useCallback(
    (selections: AgentAccessSetupSelection[]) => enqueue(() => enableWorkspacesRaw(selections)),
    [enqueue, enableWorkspacesRaw],
  )
  const disableAll = useCallback(() => enqueue(disableAllRaw), [enqueue, disableAllRaw])
  const disableWorkspace = useCallback(
    (workspaceKey: string, workspaceLabel?: string) =>
      enqueue(() => disableWorkspaceRaw(workspaceKey, workspaceLabel)),
    [enqueue, disableWorkspaceRaw],
  )

  // Workspace deletion runs through the same queue as setup/disable, so an
  // in-flight Agent access mutation can never race past the deletion check.
  const runExclusive = useCallback(
    <T,>(operation: (operations: AgentAccessExclusiveOperations) => Promise<T>): Promise<T> =>
      enqueue(() => operation({
        getView: () => viewRef.current,
        load: loadRaw,
        enable: enableRaw,
        enableWorkspaces: enableWorkspacesRaw,
        disable: disableAllRaw,
        disableWorkspace: disableWorkspaceRaw,
      })),
    [enqueue, loadRaw, enableRaw, enableWorkspacesRaw, disableAllRaw, disableWorkspaceRaw],
  )

  useEffect(() => {
    void load()
  }, [load])

  return {
    view,
    busy,
    setupFailure,
    clearSetupFailure: () => setSetupFailure(null),
    load,
    enable,
    enableWorkspaces,
    disable: disableAll,
    disableAll,
    disableWorkspace,
    runExclusive,
    statusKnown: view.state === 'disabled' || view.state === 'enabled',
    enabled: view.state === 'enabled',
  }
}
