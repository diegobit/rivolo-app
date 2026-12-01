import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccessProfile } from '../../lib/agentAccess'
import type { WorkspaceAgentCandidate } from '../../lib/workspaceAgentAccess'
import WorkspaceAgentAccessSection from './WorkspaceAgentAccessSection'

const personalProfile: AgentAccessProfile = {
  profileId: '00000000-0000-4000-8000-000000000001',
  provider: 'dropbox',
  providerAccountId: 'dbid:p',
  providerEmail: 'personal@example.test',
  providerName: 'Personal User',
  target: { path: '/personal.md' },
  timeZone: 'Europe/Rome',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  revokedAt: null,
}

const teamProfile: AgentAccessProfile = {
  profileId: '00000000-0000-4000-8000-000000000002',
  provider: 'onedrive',
  providerAccountId: 'ms-team',
  providerEmail: 'ari@aitechnologies.it',
  providerName: 'Ari',
  target: { folder: '/drives/d/items/team', folderName: 'AIT Notes' },
  dailyFolderId: '/drives/d/items/team',
  timeZone: 'Europe/Rome',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  revokedAt: null,
}

const readyPersonal: WorkspaceAgentCandidate = {
  role: 'personal',
  workspaceId: 'legacy',
  label: 'Personal',
  provider: 'dropbox',
  connected: true,
  accountId: 'dbid:p',
  accountLabel: 'personal@example.test',
  targetLabel: '/personal.md',
  daily: false,
  dailyFolderId: null,
  offlineReady: true,
  localDirty: false,
  enableTarget: { provider: 'dropbox', path: '/personal.md' },
  ready: true,
  notReadyReason: null,
}

const readyTeam: WorkspaceAgentCandidate = {
  role: 'team',
  workspaceId: 'team-ws',
  label: 'Team',
  provider: 'onedrive',
  connected: true,
  accountId: 'ms-team',
  accountLabel: 'ari@aitechnologies.it',
  targetLabel: 'AIT Notes',
  daily: true,
  dailyFolderId: '/drives/d/items/team',
  offlineReady: true,
  localDirty: false,
  enableTarget: { provider: 'onedrive', folder: '/drives/d/items/team' },
  ready: true,
  notReadyReason: null,
}

const localOnlyPersonal: WorkspaceAgentCandidate = {
  ...readyPersonal,
  provider: null,
  connected: false,
  accountId: null,
  accountLabel: null,
  targetLabel: null,
  enableTarget: null,
  ready: false,
  notReadyReason: 'Kept on this device only. Connect cloud sync before including Personal.',
}

const baseProps = {
  busy: false,
  online: true,
  advanced: false,
  personalColor: 'green' as const,
  candidates: { personal: readyPersonal, team: readyTeam },
  legacyRole: null,
  setupFailure: null,
  onChooseLegacyRole: vi.fn(),
  onEnableSelected: vi.fn(),
  onRemoveRole: vi.fn(),
  onDisableAll: vi.fn(),
  onRetryStatus: vi.fn(),
  onOpenWorkspaceSync: vi.fn(),
  onMigrateRoleDaily: vi.fn(),
}

describe('WorkspaceAgentAccessSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ tokens: [] }), { status: 200 })),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows both synced notebooks and approves both in one step', async () => {
    render(
      <WorkspaceAgentAccessSection
        {...baseProps}
        view={{ state: 'disabled', profile: null, connectionId: null, members: [], message: null }}
      />,
    )

    expect(screen.getByText('Dropbox · personal@example.test · /personal.md')).toBeVisible()
    expect(screen.getByText('OneDrive · ari@aitechnologies.it · AIT Notes')).toBeVisible()
    expect(screen.getByLabelText('Include Personal in Agent access')).toBeChecked()
    expect(screen.getByLabelText('Include Team in Agent access')).toBeChecked()

    await userEvent.click(screen.getByRole('button', { name: 'Enable Agent access' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['personal', 'team'])
  })

  it('enables Team alone when Personal is kept on the device only', async () => {
    render(
      <WorkspaceAgentAccessSection
        {...baseProps}
        candidates={{ personal: localOnlyPersonal, team: readyTeam }}
        view={{ state: 'disabled', profile: null, connectionId: null, members: [], message: null }}
      />,
    )

    expect(screen.getByLabelText('Include Personal in Agent access')).toBeDisabled()
    expect(screen.getByText(/Kept on this device only/)).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Connect Personal' }))
    expect(baseProps.onOpenWorkspaceSync).toHaveBeenCalledExactlyOnceWith('personal')

    await userEvent.click(screen.getByRole('button', { name: 'Enable Agent access' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['team'])
  })

  it('asks which notebook an ambiguous legacy profile belongs to before adding another', async () => {
    render(
      <WorkspaceAgentAccessSection
        {...baseProps}
        legacyRole="ambiguous"
        view={{
          state: 'enabled',
          mode: 'profile',
          profile: personalProfile,
          connectionId: null,
          members: [],
          message: null,
        }}
      />,
    )

    expect(screen.getByText('Identify your existing Agent access notebook')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Update Agent access' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'This is Personal' }))
    expect(baseProps.onChooseLegacyRole).toHaveBeenCalledExactlyOnceWith('personal')
  })

  it('names the failed notebook with Retry and Reconnect while keeping pre-existing access usable', async () => {
    render(
      <WorkspaceAgentAccessSection
        {...baseProps}
        setupFailure={{
          requestedRoles: ['personal', 'team'],
          role: 'team',
          provider: 'onedrive',
          message: 'OneDrive access expired. Connect again.',
          needsReconnect: true,
        }}
        view={{
          state: 'enabled',
          mode: 'connection',
          connectionId: 'conn-1',
          profile: personalProfile,
          members: [{ role: 'personal', profile: personalProfile }],
          message: null,
        }}
      />,
    )

    expect(screen.getByRole('alert')).toHaveTextContent('Team (OneDrive) could not be verified')
    expect(screen.getByRole('alert')).toHaveTextContent('Your existing Agent access was not changed')
    expect(screen.getByRole('button', { name: 'Remove Personal' })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect Team' }))
    expect(baseProps.onOpenWorkspaceSync).toHaveBeenCalledExactlyOnceWith('team')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledWith(['personal', 'team'])
  })

  it('removes an enabled notebook independently', async () => {
    render(
      <WorkspaceAgentAccessSection
        {...baseProps}
        view={{
          state: 'enabled',
          mode: 'connection',
          connectionId: 'conn-1',
          profile: personalProfile,
          members: [
            { role: 'personal', profile: personalProfile },
            { role: 'team', profile: teamProfile },
          ],
          message: null,
        }}
      />,
    )

    expect(screen.getByText('Personal & Team')).toBeVisible()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Remove Team' }))
    expect(baseProps.onRemoveRole).toHaveBeenCalledExactlyOnceWith('team')
  })

  it('keeps the enabled notebook in scope when adding another', async () => {
    const view = {
      state: 'enabled',
      mode: 'connection',
      connectionId: 'conn-1',
      profile: personalProfile,
      members: [{ role: 'personal', profile: personalProfile }],
      message: null,
    } as const
    const retainedPersonal = { ...readyPersonal, ready: false }
    const { rerender } = render(<WorkspaceAgentAccessSection
      {...baseProps}
      candidates={{ personal: retainedPersonal, team: readyTeam }}
      view={{ ...view, members: [...view.members] }}
    />)
    expect(screen.getByRole('button', { name: 'Remove Personal' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Add Team' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Disable Agent access' })).not.toBeInTheDocument()

    rerender(<WorkspaceAgentAccessSection {...baseProps} view={{ ...view, members: [...view.members] }} />)
    await userEvent.click(screen.getByRole('button', { name: 'Add Team' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['personal', 'team'])
  })
})
