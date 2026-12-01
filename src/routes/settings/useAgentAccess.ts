import { useCallback, useEffect, useState } from 'react'
import {
  AgentAccessRequestError,
  commitAgentAccessSetup,
  disableAgentAccess as disableAgentAccessRequest,
  enableAgentAccess as enableAgentAccessRequest,
  getAgentAccessStatus,
  stageAgentAccessTarget,
  startAgentAccessSetup,
  type AgentAccessEnableTarget,
  type AgentAccessStatus,
  type AgentAccessViewState,
  type AgentAccessWorkspaceRole,
} from '../../lib/agentAccess'
import type { SyncProviderId } from '../../lib/syncState'
import { retireAgentAccessWorkspaceMarker } from '../../lib/workspaceRuntime'

export type AgentAccessSafetyResult =
  | 'completed'
  | 'cancelled'
  | 'status-unknown'
  | 'disable-failed'

export type AgentAccessSetupSelection = {
  role: AgentAccessWorkspaceRole
  workspaceId: string
  target: AgentAccessEnableTarget
}

export type AgentAccessSetupFailure = {
  requestedRoles: AgentAccessWorkspaceRole[]
  role: AgentAccessWorkspaceRole | null
  provider: SyncProviderId | null
  message: string
  needsReconnect: boolean
}

export const agentAccessDisableWarning = (actionDescription: string) =>
  `${actionDescription}. Existing agent access tokens will be revoked and must be recreated; connected agents must reconnect. Continue?`

export const agentAccessRemoveNotebookWarning = (
  roleLabel: string,
  remainingLabel: string,
  actionDescription?: string,
) =>
  actionDescription
    ? `${actionDescription} and remove ${roleLabel} from Agent access. Connected agents will lose access to ${roleLabel}; ${remainingLabel} stays enabled. Continue?`
    : `Remove ${roleLabel} from Agent access? Connected agents will lose access to ${roleLabel}; ${remainingLabel} stays enabled. Continue?`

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
      profile: status.members[0].profile,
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
    const requestedRoles = selections.map((item) => item.role)
    if (!online) {
      setSetupFailure({
        requestedRoles,
        role: null,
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
      const started = await startAgentAccessSetup(requestedRoles)
      for (const selection of selections) {
        try {
          await stageAgentAccessTarget(
            selection.target,
            timeZone,
            selection.workspaceId,
            started.transactionId,
            selection.role,
          )
        } catch (error) {
          setSetupFailure({
            requestedRoles,
            role: selection.role,
            provider: selection.target.provider,
            message: errorMessage(error, 'Notebook verification failed.'),
            needsReconnect: isReconnectError(error),
          })
          return false
        }
      }
      const committed = await commitAgentAccessSetup(started.transactionId)
      setView(
        statusToView(
          committed,
          committed.members.length === 2
            ? 'Agent access enabled for Personal and Team.'
            : `Agent access enabled for ${committed.members[0]?.role === 'team' ? 'Team' : 'Personal'}.`,
        ),
      )
      return true
    } catch (error) {
      setSetupFailure({
        requestedRoles,
        role: null,
        provider: null,
        message: errorMessage(error, 'Agent access could not be enabled.'),
        needsReconnect: false,
      })
      return false
    } finally {
      setBusy(false)
    }
  }

  const disable = async () => {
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

  const disableRole = async (role: AgentAccessWorkspaceRole) => {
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
    setBusy(true)
    setSetupFailure(null)
    try {
      const next = await disableAgentAccessRequest(role)
      const roleLabel = role === 'team' ? 'Team' : 'Personal'
      setView(
        statusToView(
          next,
          next.enabled
            ? `${roleLabel} removed from Agent access.`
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
    disable,
    disableRole,
    statusKnown: view.state === 'disabled' || view.state === 'enabled',
    enabled: view.state === 'enabled',
  }
}
