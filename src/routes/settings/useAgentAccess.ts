import { useCallback, useEffect, useState } from 'react'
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

export const useAgentAccess = (online: boolean) => {
  const [view, setView] = useState<AgentAccessViewState>({
    state: 'loading',
    profile: null,
    connectionId: null,
    members: [],
    message: null,
  })
  const [busy, setBusy] = useState(false)
  const [setupFailure, setSetupFailure] = useState<AgentAccessSetupFailure | null>(null)

  const load = useCallback(async () => {
    if (!online) {
      setView((current) =>
        current.state === 'enabled' || current.state === 'disabled'
          ? { ...current, message: 'Go online to refresh Agent access.' }
          : {
              state: 'error',
              profile: null,
              connectionId: null,
              members: [],
              message: 'Go online to check Agent access.',
            },
      )
      return
    }
    setView({ state: 'loading', profile: null, connectionId: null, members: [], message: null })
    try {
      const status = await getAgentAccessStatus()
      setSetupFailure(null)
      setView(statusToView(status))
    } catch (error) {
      setView({
        state: 'error',
        profile: null,
        connectionId: null,
        members: [],
        message: errorMessage(error, 'Agent access status could not be loaded.'),
      })
    }
  }, [online])

  useEffect(() => {
    void load()
  }, [load])

  const enable = async (target: AgentAccessEnableTarget, workspaceId?: string) => {
    if (!online) {
      setView({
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
      setView(statusToView(status, 'Agent access enabled.'))
      return true
    } catch (error) {
      setView({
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
  }

  const enableWorkspaces = async (selections: AgentAccessSetupSelection[]) => {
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
      setView(statusToView(committed, enabledMessage(committed.members)))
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
  }

  const disableAll = async () => {
    if (view.state === 'disabled') return true
    if (!online) {
      setView((current) =>
        current.state === 'enabled'
          ? { ...current, message: 'Go online to disable Agent access.' }
          : {
              state: 'error',
              profile: null,
              connectionId: null,
              members: [],
              message: 'Go online to disable Agent access.',
            },
      )
      return false
    }
    setBusy(true)
    setSetupFailure(null)
    try {
      await disableAgentAccessRequest()
      retireAgentAccessWorkspaceMarker()
      setView({
        state: 'disabled',
        profile: null,
        connectionId: null,
        members: [],
        message: 'Agent access disabled.',
      })
      return true
    } catch (error) {
      const message = errorMessage(error, 'Agent access could not be disabled.')
      setView((current) =>
        current.state === 'enabled'
          ? { ...current, message }
          : { state: 'error', profile: null, connectionId: null, members: [], message },
      )
      return false
    } finally {
      setBusy(false)
    }
  }

  const disableWorkspace = async (workspaceKey: string, workspaceLabel?: string) => {
    if (view.state === 'disabled') return true
    if (!online) {
      setView((current) =>
        current.state === 'enabled'
          ? { ...current, message: 'Go online to update Agent access.' }
          : {
              state: 'error',
              profile: null,
              connectionId: null,
              members: [],
              message: 'Go online to update Agent access.',
            },
      )
      return false
    }
    const currentLabel =
      workspaceLabel ??
      view.members?.find((member) => member.workspaceKey === workspaceKey)?.workspaceLabel ??
      null
    setBusy(true)
    setSetupFailure(null)
    try {
      const next = await disableAgentAccessRequest({ workspaceKey })
      setView(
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
      setView((current) =>
        current.state === 'enabled'
          ? { ...current, message }
          : { state: 'error', profile: null, connectionId: null, members: [], message },
      )
      return false
    } finally {
      setBusy(false)
    }
  }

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
    statusKnown: view.state === 'disabled' || view.state === 'enabled',
    enabled: view.state === 'enabled',
  }
}
