import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccessProfile } from '../../lib/agentAccess'
import type { WorkspaceAgentCandidate } from '../../lib/workspaceAgentAccess'
import type { AgentAccessSetupFailure } from '../../routes/settings/useAgentAccess'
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

const studioProfile: AgentAccessProfile = {
  profileId: '00000000-0000-4000-8000-000000000002',
  provider: 'google-drive',
  providerAccountId: 'google:studio',
  providerEmail: 'studio@example.test',
  providerName: 'Studio User',
  target: { fileId: 'drive-studio', folderId: 'drive-folder', fileName: 'inbox.md' },
  dailyFolderId: 'drive-studio',
  timeZone: 'Europe/Rome',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  revokedAt: null,
}

const readyPersonal: WorkspaceAgentCandidate = {
  workspaceId: 'legacy',
  workspaceKey: 'personal',
  label: 'Personal',
  color: 'blue',
  icon: 'book',
  displayOrder: 0,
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

const readyStudio: WorkspaceAgentCandidate = {
  workspaceId: 'studio-id',
  workspaceKey: 'studio',
  label: 'Studio',
  color: 'purple',
  icon: 'compass',
  displayOrder: 1,
  provider: 'google-drive',
  connected: true,
  accountId: 'google:studio',
  accountLabel: 'studio@example.test',
  targetLabel: '/rivolo/inbox.md',
  daily: true,
  dailyFolderId: 'drive-studio',
  offlineReady: true,
  localDirty: false,
  enableTarget: {
    provider: 'google-drive',
    fileId: 'drive-studio',
    dailyFolderId: 'drive-studio',
  },
  ready: true,
  notReadyReason: null,
}

const localOnlyStudio: WorkspaceAgentCandidate = {
  ...readyStudio,
  provider: null,
  connected: false,
  accountId: null,
  accountLabel: null,
  targetLabel: null,
  daily: false,
  dailyFolderId: null,
  enableTarget: null,
  ready: false,
  notReadyReason: 'Connect cloud sync before including Studio.',
}

const baseProps = {
  busy: false,
  online: true,
  advanced: true,
  candidates: [readyPersonal, readyStudio],
  legacyWorkspaceKey: null,
  setupFailure: null,
  onChooseLegacyWorkspace: vi.fn(),
  onEnableSelected: vi.fn(),
  onRemoveWorkspace: vi.fn(),
  onDisableAll: vi.fn(),
  onRetryStatus: vi.fn(),
  onMigrateWorkspaceDaily: vi.fn(),
}

const renderSection = (props: Partial<Parameters<typeof WorkspaceAgentAccessSection>[0]> = {}) =>
  render(
    <MemoryRouter>
      <WorkspaceAgentAccessSection {...baseProps} {...props} />
    </MemoryRouter>,
  )

describe('WorkspaceAgentAccessSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ tokens: [] }), { status: 200 }),
      ),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows custom workspace names, colours, icons and readiness states', async () => {
    const user = userEvent.setup()
    renderSection({
      view: { state: 'disabled', profile: null, message: null },
      candidates: [readyPersonal, localOnlyStudio],
    })

    expect(screen.getByText('Personal')).toBeVisible()
    expect(screen.getByText('Studio')).toBeVisible()
    const studioRow = screen
      .getByLabelText('Include Studio in Agent access')
      .closest('label')!
    const studioBadge = studioRow.querySelector('.workspace-badge')!
    expect(studioBadge).toHaveAttribute('data-tone', 'purple')
    expect(studioBadge).toHaveAttribute('data-icon', 'compass')
    expect(screen.getByText('Connect cloud sync before including Studio.')).toBeVisible()
    expect(screen.getByLabelText('Include Studio in Agent access')).toBeDisabled()
    const connect = screen.getByRole('link', { name: 'Connect Studio' })
    expect(connect).toHaveAttribute(
      'href',
      '/settings?tab=workspaces&workspace=studio#settings-sync',
    )

    expect(screen.getByRole('button', { name: 'Enable Agent access' })).toBeDisabled()
    await user.click(screen.getByLabelText('Include Personal in Agent access'))
    await user.click(screen.getByRole('button', { name: 'Enable Agent access' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['personal'])
  })

  it('approves both ready workspaces in one transaction', async () => {
    const user = userEvent.setup()
    renderSection({
      view: { state: 'disabled', profile: null, message: null },
    })

    expect(screen.getByText('Dropbox · personal@example.test · /personal.md')).toBeVisible()
    expect(
      screen.getByText('Google Drive · studio@example.test · /rivolo/inbox.md'),
    ).toBeVisible()
    expect(screen.getByLabelText('Include Personal in Agent access')).not.toBeChecked()
    expect(screen.getByLabelText('Include Studio in Agent access')).not.toBeChecked()
    expect(screen.getByText('Select at least one workspace.')).toBeVisible()

    await user.click(screen.getByLabelText('Include Studio in Agent access'))
    await user.click(screen.getByLabelText('Include Personal in Agent access'))
    await user.click(screen.getByRole('button', { name: 'Enable Agent access' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['personal', 'studio'])
  })

  // A workspace included without a person's choice gives agents its notes.
  it('never includes a workspace that became ready, or a choice from before access was enabled', async () => {
    const user = userEvent.setup()
    const section = (props: Partial<Parameters<typeof WorkspaceAgentAccessSection>[0]>) => (
      <MemoryRouter>
        <WorkspaceAgentAccessSection
          {...baseProps}
          view={{ state: 'disabled', profile: null, message: null }}
          {...props}
        />
      </MemoryRouter>
    )
    const include = (label: string) => screen.getByLabelText(`Include ${label} in Agent access`)
    const { rerender } = render(section({ candidates: [readyPersonal, localOnlyStudio] }))
    await user.click(include('Personal'))
    rerender(section({}))
    expect(include('Personal')).toBeChecked()
    expect(include('Studio')).not.toBeChecked()

    // Chosen, then disconnected and connected again: that is a new choice.
    await user.click(include('Studio'))
    rerender(section({ candidates: [readyPersonal, localOnlyStudio] }))
    rerender(section({}))
    expect(include('Studio')).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Enable Agent access' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['personal'])

    rerender(section({
      view: {
        state: 'enabled',
        mode: 'connection',
        connectionId: '00000000-0000-4000-8000-000000000020',
        profile: personalProfile,
        members: [{ workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0, profile: personalProfile }],
        message: null,
      },
    }))
    rerender(section({}))
    expect(include('Personal')).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Enable Agent access' })).toBeDisabled()
  })

  it('removes one member, disables all, and exposes touch-friendly actions', async () => {
    const user = userEvent.setup()
    renderSection({
      view: {
        state: 'enabled',
        mode: 'connection',
        connectionId: '00000000-0000-4000-8000-000000000020',
        profile: personalProfile,
        members: [
          {
            workspaceKey: 'personal',
            workspaceLabel: 'Personal',
            displayOrder: 0,
            profile: personalProfile,
          },
          {
            workspaceKey: 'studio',
            workspaceLabel: 'Studio',
            displayOrder: 1,
            profile: studioProfile,
          },
        ],
        message: null,
      },
    })

    expect(screen.getByText('Personal & Studio')).toBeVisible()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    const removeStudio = screen.getByRole('button', { name: 'Remove Studio' })
    expect(removeStudio).toHaveClass('min-h-11')
    await user.click(removeStudio)
    expect(baseProps.onRemoveWorkspace).toHaveBeenCalledExactlyOnceWith('studio')

    await user.click(screen.getByRole('button', { name: 'Disable Agent access' }))
    expect(baseProps.onDisableAll).toHaveBeenCalledOnce()
  })

  it('offers a connection update when a workspace is renamed or its target changes', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <MemoryRouter>
        <WorkspaceAgentAccessSection
          {...baseProps}
          view={{
            state: 'enabled',
            mode: 'connection',
            connectionId: '00000000-0000-4000-8000-000000000020',
            profile: studioProfile,
            members: [
              {
                workspaceKey: 'studio',
                workspaceLabel: 'Old Studio',
                displayOrder: 1,
                profile: studioProfile,
              },
            ],
            message: null,
          }}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('Name changed')).toBeVisible()
    expect(
      screen.getByText(/Connection currently uses “Old Studio”/),
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Update connection' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['studio'])

    rerender(
      <MemoryRouter>
        <WorkspaceAgentAccessSection
          {...baseProps}
          view={{
            state: 'enabled',
            mode: 'connection',
            connectionId: '00000000-0000-4000-8000-000000000020',
            profile: studioProfile,
            members: [
              {
                workspaceKey: 'studio',
                workspaceLabel: 'Studio',
                displayOrder: 1,
                profile: studioProfile,
              },
            ],
            message: null,
          }}
          candidates={[
            readyPersonal,
            {
              ...readyStudio,
              enableTarget: {
                provider: 'google-drive',
                fileId: 'different-file',
              },
            },
          ]}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('Target changed')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Update Agent access' }))
    expect(baseProps.onEnableSelected).toHaveBeenLastCalledWith(['studio'])
  })

  it('cannot retry an initial grant after a workspace is unchecked', async () => {
    const user = userEvent.setup()
    const view = { state: 'disabled' as const, profile: null, message: null }
    const { rerender } = renderSection({ view })
    await user.click(screen.getByLabelText('Include Personal in Agent access'))
    await user.click(screen.getByLabelText('Include Studio in Agent access'))
    await user.click(screen.getByRole('button', { name: 'Enable Agent access' }))

    rerender(
      <MemoryRouter>
        <WorkspaceAgentAccessSection
          {...baseProps}
          view={view}
          setupFailure={{
            requestedWorkspaceKeys: ['personal', 'studio'],
            workspaceKey: null,
            workspaceLabel: null,
            provider: null,
            needsReconnect: false,
            message: 'Verification failed.',
          }}
        />
      </MemoryRouter>,
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
    await user.click(screen.getByLabelText('Include Studio in Agent access'))
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Enable Agent access' }))
    expect(baseProps.onEnableSelected).toHaveBeenLastCalledWith(['personal'])
  })

  it('names a failed workspace and keeps existing access usable on retry', async () => {
    const setupFailure: AgentAccessSetupFailure = {
      requestedWorkspaceKeys: ['personal', 'studio'],
      workspaceKey: 'studio',
      workspaceLabel: 'Studio',
      provider: 'google-drive',
      message: 'Google Drive access expired. Connect again.',
      needsReconnect: true,
    }
    const user = userEvent.setup()
    renderSection({
      view: {
        state: 'enabled',
        mode: 'connection',
        connectionId: '00000000-0000-4000-8000-000000000020',
        profile: personalProfile,
        members: [
          {
            workspaceKey: 'personal',
            workspaceLabel: 'Personal',
            displayOrder: 0,
            profile: personalProfile,
          },
        ],
        message: null,
      },
      setupFailure,
    })

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Studio (Google Drive) could not be verified',
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Your existing Agent access was not changed and remains usable.',
    )
    expect(screen.getByRole('link', { name: 'Reconnect Studio' })).toHaveAttribute(
      'href',
      '/settings?tab=workspaces&workspace=studio#settings-sync',
    )
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(baseProps.onEnableSelected).toHaveBeenCalledExactlyOnceWith(['personal', 'studio'])
  })

  it('shows connection details and access tokens for the active connection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tokens: [
              {
                tokenId: '00000000-0000-4000-8000-000000000011',
                name: 'Combined desktop agent',
                prefix: 'rvl_example1',
                scopes: ['notes:read', 'notes:write'],
                createdAt: '2026-10-01T00:00:00.000Z',
                lastUsedAt: null,
                revokedAt: null,
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    )
    renderSection({
      view: {
        state: 'enabled',
        mode: 'connection',
        connectionId: '00000000-0000-4000-8000-000000000020',
        profile: personalProfile,
        members: [
          {
            workspaceKey: 'personal',
            workspaceLabel: 'Personal',
            displayOrder: 0,
            profile: personalProfile,
          },
          {
            workspaceKey: 'studio',
            workspaceLabel: 'Studio',
            displayOrder: 1,
            profile: studioProfile,
          },
        ],
        message: null,
      },
    })

    expect(await screen.findByText('Combined desktop agent')).toBeVisible()
    await userEvent.click(screen.getByText('Connection details'))
    expect(screen.getByText(/Studio profile/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Copy setup prompt' })).toBeVisible()
  })

  it('removes a workspace from the daily migration shortcut', async () => {
    const user = userEvent.setup()
    renderSection({
      view: {
        state: 'enabled',
        mode: 'connection',
        connectionId: '00000000-0000-4000-8000-000000000020',
        profile: personalProfile,
        members: [
          {
            workspaceKey: 'studio',
            workspaceLabel: 'Studio',
            displayOrder: 1,
            profile: { ...studioProfile, dailyFolderId: undefined },
          },
        ],
        message: null,
      },
      candidates: [readyPersonal, { ...readyStudio, color: 'purple' }],
    })

    const migrate = screen.getByRole('button', { name: 'Move Studio to daily sync' })
    expect(migrate).toHaveClass('min-h-11')
    await user.click(migrate)
    await waitFor(() =>
      expect(baseProps.onMigrateWorkspaceDaily).toHaveBeenCalledExactlyOnceWith('studio'),
    )
  })
})
