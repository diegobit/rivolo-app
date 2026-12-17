import { useId, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  agentAccessTargetLabel,
  RIVOLO_MCP_ENDPOINT,
  type AgentAccessConnectionMember,
  type AgentAccessProfile,
  type AgentAccessViewState,
} from '../../lib/agentAccess'
import { buildAgentSetupPrompt } from '../../lib/agentSetupPrompt'
import { SYNC_PROVIDER_LABELS } from '../../lib/syncState'
import { buttonDangerQuiet, buttonPrimary, buttonSecondary } from '../../lib/ui'
import {
  profileMatchesCandidate,
  workspaceSyncSettingsUrl,
  type LegacyProfileWorkspaceResolution,
  type WorkspaceAgentCandidate,
} from '../../lib/workspaceAgentAccess'
import type { AgentAccessSetupFailure } from '../../routes/settings/useAgentAccess'
import AgentAccessTokensPanel from './AgentAccessTokensPanel'
import DisclosureSummary from './DisclosureSummary'
import WorkspaceBadge from '../workspaces/WorkspaceBadge'

type WorkspaceAgentAccessSectionProps = {
  view: AgentAccessViewState
  actionStatus?: string | null
  busy: boolean
  online: boolean
  advanced?: boolean
  candidates: WorkspaceAgentCandidate[] | null
  legacyWorkspaceKey: LegacyProfileWorkspaceResolution
  setupFailure: AgentAccessSetupFailure | null
  onChooseLegacyWorkspace: (workspaceKey: string) => void
  onEnableSelected: (workspaceKeys: string[]) => void | Promise<void>
  onRemoveWorkspace: (workspaceKey: string) => void | Promise<void>
  onDisableAll: () => void | Promise<void>
  onRetryStatus: () => void | Promise<void>
  onMigrateWorkspaceDaily: (workspaceKey: string) => void | Promise<void>
}

const profileSummaryLine = (profile: AgentAccessProfile) =>
  [
    SYNC_PROVIDER_LABELS[profile.provider],
    profile.providerEmail ?? profile.providerName ?? null,
    agentAccessTargetLabel(profile),
  ]
    .filter(Boolean)
    .join(' · ')

const candidateSummaryLine = (candidate: WorkspaceAgentCandidate) => {
  if (!candidate.provider) return 'On this device only'
  return [
    SYNC_PROVIDER_LABELS[candidate.provider],
    candidate.accountLabel,
    candidate.targetLabel,
  ]
    .filter(Boolean)
    .join(' · ')
}

const sortMembers = (members: Iterable<AgentAccessConnectionMember>) =>
  [...members].sort(
    (left, right) =>
      left.displayOrder - right.displayOrder ||
      left.workspaceKey.localeCompare(right.workspaceKey),
  )

export default function WorkspaceAgentAccessSection({
  view,
  actionStatus,
  busy,
  online,
  advanced = false,
  candidates,
  legacyWorkspaceKey,
  setupFailure,
  onChooseLegacyWorkspace,
  onEnableSelected,
  onRemoveWorkspace,
  onDisableAll,
  onRetryStatus,
  onMigrateWorkspaceDaily,
}: WorkspaceAgentAccessSectionProps) {
  const headingId = useId()
  const [copyStatus, setCopyStatus] = useState<string | null>(null)
  const [chosenKeys, setChosenKeys] = useState<string[]>([])
  const isConnectionView = view.state === 'enabled' && view.mode === 'connection'

  const activeMembersByKey = useMemo(() => {
    const map = new Map<string, AgentAccessConnectionMember>()
    if (view.state !== 'enabled') return map
    if (view.state === 'enabled' && view.mode === 'connection' && view.members?.length) {
      for (const member of view.members) map.set(member.workspaceKey, member)
      return map
    }
    if (view.state === 'enabled' && legacyWorkspaceKey && legacyWorkspaceKey !== 'ambiguous') {
      const candidate = candidates?.find(
        (item) => item.workspaceKey === legacyWorkspaceKey,
      )
      map.set(legacyWorkspaceKey, {
        workspaceKey: legacyWorkspaceKey,
        workspaceLabel: candidate?.label ?? legacyWorkspaceKey,
        displayOrder: candidate?.displayOrder ?? 0,
        profile: view.profile,
      })
    }
    return map
  }, [candidates, legacyWorkspaceKey, view])

  const sortedMembers = useMemo(
    () => sortMembers(activeMembersByKey.values()),
    [activeMembersByKey],
  )
  const enabledKeys = sortedMembers.map((member) => member.workspaceKey)
  const enabledCandidates = (candidates ?? []).filter((candidate) =>
    activeMembersByKey.has(candidate.workspaceKey),
  )
  const enabledLabels = sortedMembers.map(
    (member) =>
      candidates?.find((candidate) => candidate.workspaceKey === member.workspaceKey)?.label ??
      member.workspaceLabel,
  )
  const legacyAmbiguous =
    view.state === 'enabled' &&
    view.mode !== 'connection' &&
    legacyWorkspaceKey === 'ambiguous'

  const selectingInitialWorkspaces = view.state === 'disabled'
  const needsWorkspaceSync =
    selectingInitialWorkspaces &&
    Boolean(candidates) &&
    candidates!.length > 0 &&
    !candidates!.some((candidate) => candidate.ready)
  // Only a person's own choice includes a workspace. A choice ends when access is
  // enabled or the workspace stops being ready, so it never returns by itself.
  const keptKeys =
    view.state === 'enabled'
      ? []
      : candidates
        ? chosenKeys.filter((key) =>
            candidates.some((candidate) => candidate.ready && candidate.workspaceKey === key),
          )
        : chosenKeys
  if (keptKeys.length !== chosenKeys.length) setChosenKeys(keptKeys)
  const selectedKeys = (candidates ?? [])
    .filter((candidate) => keptKeys.includes(candidate.workspaceKey))
    .map((candidate) => candidate.workspaceKey)
  const enabledWorkspacesReady = enabledCandidates.every((candidate) => candidate.ready)
  const hasChangedTarget = enabledCandidates.some((candidate) => {
    const member = activeMembersByKey.get(candidate.workspaceKey)
    return Boolean(
      member && candidate.ready && !profileMatchesCandidate(member.profile, candidate),
    )
  })
  const hasChangedIdentity = enabledCandidates.some((candidate) => {
    const member = activeMembersByKey.get(candidate.workspaceKey)
    return Boolean(
      member &&
        candidate.ready &&
        isConnectionView &&
        (member.workspaceLabel !== candidate.label ||
          member.displayOrder !== candidate.displayOrder),
    )
  })
  const needsUpdate = hasChangedTarget || hasChangedIdentity
  const hasAddableWorkspace =
    enabledKeys.length > 0 &&
    Boolean(
      candidates?.some(
        (candidate) => !activeMembersByKey.has(candidate.workspaceKey) && candidate.ready,
      ),
    )
  const canRetry = Boolean(
    setupFailure &&
      candidates &&
      (!selectingInitialWorkspaces ||
        (selectedKeys.length === setupFailure.requestedWorkspaceKeys.length &&
          selectedKeys.every((key) => setupFailure.requestedWorkspaceKeys.includes(key)))) &&
      setupFailure.requestedWorkspaceKeys.every((workspaceKey) =>
        candidates.find((candidate) => candidate.workspaceKey === workspaceKey)?.ready,
      ) &&
      enabledKeys.every((workspaceKey) =>
        setupFailure.requestedWorkspaceKeys.includes(workspaceKey),
      ),
  )

  const badgeLabel =
    view.state === 'loading'
      ? 'Checking'
      : view.state === 'error'
        ? 'Unavailable'
        : view.state === 'disabled'
          ? 'Disabled'
          : enabledLabels.length === 2
            ? `${enabledLabels[0]} & ${enabledLabels[1]}`
            : enabledLabels.length === 1
              ? `${enabledLabels[0]} only`
              : 'Enabled'

  const tokenOwnerKey =
    view.state === 'enabled'
      ? `${view.connectionId ?? view.profile.profileId}:${enabledKeys.slice().sort().join(',')}`
      : null

  const copyEndpoint = async () => {
    try {
      await navigator.clipboard.writeText(RIVOLO_MCP_ENDPOINT)
      setCopyStatus('Copied.')
    } catch {
      setCopyStatus('Copy failed. Select the endpoint and copy it manually.')
    }
  }

  const copySetupPrompt = async () => {
    try {
      await navigator.clipboard.writeText(buildAgentSetupPrompt())
      setCopyStatus('Setup prompt copied. Replace the token placeholder before connecting.')
    } catch {
      setCopyStatus('Could not copy the setup prompt. Try again.')
    }
  }

  const showSelectionControls =
    (view.state === 'disabled' || view.state === 'enabled') && !legacyAmbiguous

  const orderedEnabledWith = (extraKey?: string) =>
    (candidates ?? [])
      .filter(
        (candidate) =>
          activeMembersByKey.has(candidate.workspaceKey) || candidate.workspaceKey === extraKey,
      )
      .map((candidate) => candidate.workspaceKey)

  return (
    <section
      id="settings-agent-access"
      aria-labelledby={headingId}
      className="settings-card scroll-mt-2 sm:scroll-mt-20"
    >
      <div>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 id={headingId} className="settings-title">
            Agent access
          </h2>
          <span
            className={`inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5 break-words text-xs font-semibold before:h-1.5 before:w-1.5 before:shrink-0 before:rounded-full before:bg-current ${
              view.state === 'enabled'
                ? 'text-green-800'
                : view.state === 'error'
                  ? 'text-amber-800'
                  : 'text-slate-600'
            }`}
          >
            {badgeLabel}
          </span>
        </div>
        <p className="mt-0.5 text-sm text-slate-500">
          Choose which workspaces external tools can access.
        </p>
        {needsWorkspaceSync && (
          <p className="mt-2 text-sm text-slate-600">
            Connect cloud sync for the workspace you want to share.
          </p>
        )}
      </div>

      {view.state === 'loading' && (
        <p className="mt-3 text-xs text-slate-500" role="status">
          Checking Agent access…
        </p>
      )}

      {view.state === 'error' && (
        <div className="mt-3 space-y-2" role="alert">
          <p className="text-xs text-rose-700">{view.message}</p>
          <button
            className={`${buttonSecondary} min-h-11`}
            type="button"
            disabled={busy || !online}
            onClick={() => void onRetryStatus()}
          >
            Retry
          </button>
        </div>
      )}

      {legacyAmbiguous && view.state === 'enabled' && (
        <div className="mt-4 space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
          <p className="text-sm font-semibold text-amber-900">
            Identify your existing Agent access workspace
          </p>
          <p className="text-xs text-amber-800">
            This browser already has Agent access enabled for{' '}
            <span className="font-semibold">{profileSummaryLine(view.profile)}</span>. Choose
            which workspace it belongs to before adding another.
          </p>
          <div className="flex flex-wrap gap-2">
            {(candidates ?? []).map((candidate) => (
              <button
                key={candidate.workspaceKey}
                type="button"
                className={`${buttonSecondary} min-h-11`}
                disabled={busy}
                onClick={() => onChooseLegacyWorkspace(candidate.workspaceKey)}
              >
                This is {candidate.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {showSelectionControls && candidates && (
        <div className="mt-3 divide-y divide-slate-200 border-y border-slate-200">
          {candidates.map((candidate) => {
            const member = activeMembersByKey.get(candidate.workspaceKey)
            const matched = member
              ? profileMatchesCandidate(member.profile, candidate)
              : false
            const labelChanged = Boolean(
              member &&
                matched &&
                isConnectionView &&
                member.workspaceLabel !== candidate.label,
            )
            const needsDailyMove = Boolean(
              member &&
                matched &&
                !member.profile.dailyFolderId &&
                candidate.daily &&
                candidate.dailyFolderId,
            )
            const rowBadge = member
              ? !matched
                ? { text: 'Target changed', className: 'bg-amber-100 text-amber-800' }
                : labelChanged
                  ? { text: 'Name changed', className: 'bg-amber-100 text-amber-800' }
                  : { text: 'Enabled', className: 'bg-green-200 text-green-800' }
              : candidate.ready
                ? {
                    text: 'Ready',
                    className:
                      'bg-[var(--theme-accent-soft)] text-[var(--theme-accent-muted-text)]',
                  }
                : {
                    text: candidate.provider ? 'Needs sync' : 'Not connected',
                    className: 'bg-slate-200 text-slate-600',
                  }

            const syncUrl = workspaceSyncSettingsUrl(candidate.workspaceKey)
            const syncLink = !candidate.ready && (
              <Link
                to={syncUrl}
                className={`${buttonSecondary} min-h-11 shrink-0`}
                aria-label={
                  candidate.provider
                    ? `Open ${candidate.label} sync`
                    : `Connect ${candidate.label}`
                }
              >
                {candidate.provider ? 'Open sync' : 'Connect'}
              </Link>
            )
            const details = (
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <WorkspaceBadge
                    icon={candidate.icon}
                    color={candidate.color}
                    size="option"
                  />
                  <span className="min-w-0 break-words text-sm font-semibold text-slate-700">
                    {candidate.label}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${rowBadge.className}`}
                  >
                    {rowBadge.text}
                  </span>
                </div>
                {(candidate.ready || candidate.provider) && (
                  <p className="mt-1 break-words text-xs text-slate-600">
                    {candidateSummaryLine(candidate)}
                  </p>
                )}
                {member && !matched && (
                  <p className="mt-1 break-words text-xs text-amber-800">
                    Agent access currently uses {profileSummaryLine(member.profile)}.
                  </p>
                )}
                {labelChanged && member && (
                  <p className="mt-1 break-words text-xs text-amber-800">
                    Connection currently uses “{member.workspaceLabel}”. Update the connection to
                    use “{candidate.label}”.
                  </p>
                )}
                {!candidate.ready && candidate.notReadyReason && (
                  <p className="mt-1 break-words text-xs text-slate-500">
                    {candidate.notReadyReason}
                  </p>
                )}
              </div>
            )

            return (
              <div
                key={candidate.workspaceKey}
                className="rounded-xl bg-[var(--theme-surface-soft)] my-2 p-3"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                  {selectingInitialWorkspaces ? (
                    <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
                      <input
                        type="checkbox"
                        aria-label={`Include ${candidate.label} in Agent access`}
                        className="settings-checkbox mt-0.5 h-5 w-5 shrink-0 cursor-pointer disabled:cursor-not-allowed"
                        checked={selectedKeys.includes(candidate.workspaceKey)}
                        disabled={!candidate.ready || busy}
                        onChange={(event) => {
                          const checked = event.target.checked
                          setChosenKeys((current) => [
                            ...current.filter((key) => key !== candidate.workspaceKey),
                            ...(checked ? [candidate.workspaceKey] : []),
                          ])
                        }}
                      />
                      {details}
                    </label>
                  ) : (
                    details
                  )}
                  <div className="flex justify-end empty:hidden sm:shrink-0">
                    {member ? (
                      <button
                        type="button"
                        aria-label={`Remove ${candidate.label}`}
                        className={`${buttonDangerQuiet} min-h-11 shrink-0`}
                        disabled={busy || !online}
                        onClick={() => void onRemoveWorkspace(candidate.workspaceKey)}
                      >
                        Remove
                      </button>
                    ) : (
                      !candidate.ready
                        ? syncLink
                        : view.state === 'enabled' &&
                          enabledKeys.length > 0 && (
                            <button
                              type="button"
                              aria-label={`Add ${candidate.label}`}
                              className={`${buttonSecondary} min-h-11 shrink-0`}
                              disabled={busy || !online || !enabledWorkspacesReady || needsUpdate}
                              onClick={() =>
                                void onEnableSelected(
                                  orderedEnabledWith(candidate.workspaceKey),
                                )
                              }
                            >
                              Add
                            </button>
                          )
                    )}
                  </div>
                </div>
                {member && syncLink && <div className="mt-2">{syncLink}</div>}
                {needsDailyMove && (
                  <button
                    type="button"
                    className={`${buttonSecondary} mt-2 min-h-11`}
                    disabled={busy || !online}
                    onClick={() => void onMigrateWorkspaceDaily(candidate.workspaceKey)}
                  >
                    Move {candidate.label} to daily sync
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}

      {setupFailure && (
        <div
          className="mt-3 space-y-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800"
          role="alert"
        >
          <p className="font-semibold">
            {setupFailure.workspaceLabel
              ? `${setupFailure.workspaceLabel}${
                  setupFailure.provider
                    ? ` (${SYNC_PROVIDER_LABELS[setupFailure.provider]})`
                    : ''
                } could not be verified`
              : 'Agent access could not be updated'}
          </p>
          <p>{setupFailure.message}</p>
          {view.state === 'enabled' && (
            <p className="text-rose-700">
              Your existing Agent access was not changed and remains usable.
            </p>
          )}
          <div className="flex flex-wrap gap-2 pt-1">
            {showSelectionControls && canRetry && (
              <button
                type="button"
                className={`${buttonSecondary} min-h-11`}
                disabled={busy || !online}
                onClick={() => void onEnableSelected(setupFailure.requestedWorkspaceKeys)}
              >
                Retry
              </button>
            )}
            {setupFailure.workspaceKey &&
              setupFailure.workspaceLabel &&
              candidates?.some(
                (candidate) => candidate.workspaceKey === setupFailure.workspaceKey,
              ) && (
                <Link
                  to={workspaceSyncSettingsUrl(setupFailure.workspaceKey)}
                  className={`${buttonSecondary} min-h-11`}
                >
                  {setupFailure.needsReconnect
                    ? `Reconnect ${setupFailure.workspaceLabel}`
                    : `Open ${setupFailure.workspaceLabel} sync`}
                </Link>
              )}
          </div>
        </div>
      )}

      {selectingInitialWorkspaces && (
        <div className="mt-3 space-y-2">
          <button
            type="button"
            className={`${buttonPrimary} min-h-11 w-full sm:w-auto`}
            disabled={busy || !online || selectedKeys.length === 0}
            onClick={() => void onEnableSelected(selectedKeys)}
          >
            {busy ? 'Enabling…' : 'Enable Agent access'}
          </button>
          {!needsWorkspaceSync && candidates && selectedKeys.length === 0 && (
            <p className="text-xs text-slate-600">Select at least one workspace.</p>
          )}
        </div>
      )}

      {view.state === 'enabled' && needsUpdate && (
        <button
          type="button"
          className={`${buttonPrimary} mt-3 min-h-11 w-full sm:w-auto`}
          disabled={busy || !online || !enabledWorkspacesReady}
          onClick={() => void onEnableSelected(enabledKeys)}
        >
          {busy
            ? 'Updating…'
            : hasChangedTarget
              ? 'Update Agent access'
              : 'Update connection'}
        </button>
      )}

      {view.state === 'enabled' && hasAddableWorkspace && (
        <p className="mt-3 text-xs text-slate-500">
          {needsUpdate
            ? 'Update the changed workspace before adding another.'
            : !enabledWorkspacesReady
              ? 'Restore sync for the enabled workspace before adding another.'
              : 'Reconnect existing clients or create a new token to give them access to an added workspace.'}
        </p>
      )}

      {view.state === 'enabled' && tokenOwnerKey && (
        <div className="mt-4 space-y-4">
          {advanced && (
            <details className="settings-disclosure">
              <DisclosureSummary>Connection details</DisclosureSummary>
              <dl className="grid gap-2 text-xs text-slate-600 sm:grid-cols-2">
                {view.connectionId && (
                  <div className="min-w-0">
                    <dt className="font-semibold text-slate-500">Connection ID</dt>
                    <dd className="break-all">{view.connectionId}</dd>
                  </div>
                )}
                {sortedMembers.map((member) => (
                  <div key={member.profile.profileId} className="min-w-0">
                    <dt className="font-semibold text-slate-500">
                      {member.workspaceLabel} profile
                    </dt>
                    <dd className="break-all">
                      {agentAccessTargetLabel(member.profile)} ({member.profile.profileId})
                    </dd>
                  </div>
                ))}
              </dl>
            </details>
          )}

          <AgentAccessTokensPanel
            key={tokenOwnerKey}
            profileId={tokenOwnerKey}
            online={online}
            advanced={advanced}
          />
        </div>
      )}

      {(view.message || (view.state === 'enabled' && actionStatus)) &&
        view.state !== 'error' && (
          <p className="mt-3 text-xs text-slate-500" role="status">
            {view.message || actionStatus}
          </p>
        )}

      <div className="mt-4 space-y-3 border-t border-slate-200 pt-2">
        {advanced && (
          <details className="settings-disclosure">
            <DisclosureSummary>MCP endpoint</DisclosureSummary>
            <div className="mt-1 flex flex-col gap-2 sm:flex-row">
              <code className="min-h-11 min-w-0 flex-1 break-all rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700">
                {RIVOLO_MCP_ENDPOINT}
              </code>
              <button
                className={`${buttonSecondary} min-h-11 shrink-0`}
                type="button"
                onClick={() => void copyEndpoint()}
              >
                Copy endpoint
              </button>
            </div>
          </details>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <button
            className={`${view.state === 'enabled' ? buttonPrimary : buttonSecondary} min-h-11 w-full sm:w-auto`}
            type="button"
            onClick={() => void copySetupPrompt()}
          >
            Copy setup prompt
          </button>
          {view.state === 'enabled' && (
            <button
              className={`${buttonDangerQuiet} min-h-11`}
              type="button"
              disabled={busy || !online}
              onClick={() => void onDisableAll()}
            >
              {busy ? 'Disabling…' : 'Disable Agent access'}
            </button>
          )}
        </div>
        {copyStatus && (
          <p className="text-xs text-slate-500" role="status">
            {copyStatus}
          </p>
        )}
      </div>
    </section>
  )
}
