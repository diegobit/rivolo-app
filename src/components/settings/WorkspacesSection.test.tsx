import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspaceStore } from '../../lib/workspaceRuntime'
import type { WorkspaceRecord } from '../../lib/workspaceRegistry'
import WorkspacesSection from './WorkspacesSection'

const workspaceProviders = vi.hoisted(() => ({
  getWorkspaceProviders: vi.fn(),
}))

vi.mock('../../lib/workspaceProviders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/workspaceProviders')>()
  return {
    ...actual,
    getWorkspaceProviders: workspaceProviders.getWorkspaceProviders,
  }
})

const personal: WorkspaceRecord = {
  id: 'legacy',
  key: 'personal',
  name: 'Personal',
  color: 'blue',
  icon: 'book',
  createdAt: 0,
}

const work: WorkspaceRecord = {
  id: 'work-id',
  key: 'work',
  name: 'Work',
  color: 'green',
  icon: 'briefcase',
  createdAt: 1,
}

type FakeProvider = {
  sync: {
    getActiveProviderId: ReturnType<typeof vi.fn>
    getActiveProviderStatus: ReturnType<typeof vi.fn>
  }
}

const makeProvider = (
  provider: 'dropbox' | 'google-drive' | null,
  options: { connected?: boolean; lastSyncAt?: number | null } = {},
): FakeProvider => ({
  sync: {
    getActiveProviderId: vi.fn(async () => provider),
    getActiveProviderStatus: vi.fn(async () => ({
      connected: provider === null ? false : options.connected ?? true,
      lastSyncAt: options.lastSyncAt ?? null,
      targetName: provider ? '/inbox.md' : null,
      localDirty: false,
    })),
  },
})

const createWorkspace = vi.fn()
const updateWorkspace = vi.fn()
const reorderWorkspaces = vi.fn()
const deleteWorkspace = vi.fn()

const registryOf = (workspaces: WorkspaceRecord[]) => ({ version: 2 as const, workspaces })

const setWorkspaces = (workspaces: WorkspaceRecord[]) => {
  useWorkspaceStore.setState({ registry: registryOf(workspaces) })
}

function Harness({ children }: { children?: ReactNode }) {
  const location = useLocation()
  const registry = useWorkspaceStore((state) => state.registry)
  const key = new URLSearchParams(location.search).get('workspace')
  const selected = registry?.workspaces.find((workspace) => workspace.key === key)?.id ??
    registry?.workspaces[0]?.id ?? null
  return (
    <>
      <output data-testid="location">{location.search}{location.hash}</output>
      <WorkspacesSection selectedWorkspaceId={selected} refreshKey="0">
        {children}
      </WorkspacesSection>
    </>
  )
}

const renderSection = (initialEntry = '/settings?tab=workspaces', children?: ReactNode) =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Harness>{children}</Harness>
    </MemoryRouter>,
  )

beforeEach(() => {
  vi.clearAllMocks()
  workspaceProviders.getWorkspaceProviders.mockImplementation((workspaceId: string) =>
    workspaceId === work.id
      ? makeProvider('google-drive', { connected: false })
      : makeProvider(null))

  createWorkspace.mockImplementation(async (input: { name: string; color: string; icon: string }) => {
    const created: WorkspaceRecord = {
      id: 'new-workspace',
      key: input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'workspace',
      name: input.name.trim(),
      color: input.color as WorkspaceRecord['color'],
      icon: input.icon as WorkspaceRecord['icon'],
      createdAt: 2,
    }
    setWorkspaces([...(useWorkspaceStore.getState().registry?.workspaces ?? []), created])
    return created
  })
  updateWorkspace.mockImplementation(async (id: string, patch: Partial<WorkspaceRecord>) => {
    const registry = useWorkspaceStore.getState().registry!
    const workspaces = registry.workspaces.map((workspace) =>
      workspace.id === id ? { ...workspace, ...patch } : workspace)
    setWorkspaces(workspaces)
    return workspaces.find((workspace) => workspace.id === id)!
  })
  reorderWorkspaces.mockImplementation(async (orderedIds: string[]) => {
    const registry = useWorkspaceStore.getState().registry!
    const byId = new Map(registry.workspaces.map((workspace) => [workspace.id, workspace]))
    setWorkspaces(orderedIds.map((id) => byId.get(id)!))
  })
  deleteWorkspace.mockImplementation(async (id: string) => {
    const registry = useWorkspaceStore.getState().registry!
    setWorkspaces(registry.workspaces.filter((workspace) => workspace.id !== id))
  })

  useWorkspaceStore.setState({
    status: 'ready',
    registry: registryOf([personal]),
    view: 'legacy',
    activeId: 'legacy',
    switching: false,
    error: null,
    createWorkspace,
    updateWorkspace,
    reorderWorkspaces,
    deleteWorkspace,
  })
})

describe('WorkspacesSection', () => {
  it('adds a second workspace from the inline form and selects it for setup', async () => {
    const user = userEvent.setup()
    renderSection('/settings?tab=workspaces')

    expect(screen.queryByRole('button', { name: 'Customize Personal' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add workspace' }))

    const nameInput = screen.getByLabelText('Name')
    expect(nameInput).toHaveAttribute('placeholder', 'Work')
    expect(screen.getByText('Green · Person')).toBeVisible()
    await user.type(nameInput, 'Work')
    await user.click(screen.getByRole('button', { name: 'Create workspace' }))

    await waitFor(() => {
      expect(createWorkspace).toHaveBeenCalledExactlyOnceWith({
        name: 'Work',
        color: 'green',
        icon: 'person',
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('tab=workspaces&workspace=work')
    })
    expect(screen.getByRole('heading', { name: 'Work' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Add workspace' })).not.toBeInTheDocument()
  })

  it('hides Add workspace once two workspaces exist', async () => {
    setWorkspaces([personal, work])
    renderSection('/settings?tab=workspaces&workspace=personal')

    expect(await screen.findByRole('link', { name: /Personal/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Add workspace' })).not.toBeInTheDocument()
  })

  it('edits name, color and icon inline with friendly validation', async () => {
    const user = userEvent.setup()
    setWorkspaces([personal, work])
    renderSection('/settings?tab=workspaces&workspace=personal')

    await user.click(screen.getByRole('button', { name: 'Customize Personal' }))
    const nameInput = screen.getByLabelText('Name')
    expect(nameInput).toHaveValue('Personal')
    expect(screen.getByRole('radio', { name: 'Blue' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Book' })).toBeChecked()

    await user.clear(nameInput)
    await user.tab()
    expect(await screen.findByText('Enter a workspace name.')).toBeVisible()
    expect(updateWorkspace).not.toHaveBeenCalled()

    await user.type(nameInput, 'Studio')
    await user.tab()
    await waitFor(() => {
      expect(updateWorkspace).toHaveBeenCalledWith('legacy', { name: 'Studio' })
    })
    expect(screen.getByRole('link', { name: /Studio/ })).toBeVisible()

    await user.click(screen.getByRole('radio', { name: 'Purple' }))
    await waitFor(() => {
      expect(updateWorkspace).toHaveBeenLastCalledWith('legacy', { color: 'purple' })
    })
    expect(screen.getByRole('radio', { name: 'Purple' })).toBeChecked()

    await user.click(screen.getByRole('radio', { name: 'Compass' }))
    await waitFor(() => {
      expect(updateWorkspace).toHaveBeenLastCalledWith('legacy', { icon: 'compass' })
    })
    expect(screen.getByRole('radio', { name: 'Compass' })).toBeChecked()
  })

  it('reorders the two workspaces with move buttons', async () => {
    const user = userEvent.setup()
    setWorkspaces([personal, work])
    renderSection('/settings?tab=workspaces&workspace=personal')

    await user.click(screen.getByRole('button', { name: 'Customize Personal' }))
    expect(screen.getByRole('button', { name: 'Move Personal up' })).toBeDisabled()
    const moveDown = screen.getByRole('button', { name: 'Move Personal down' })
    expect(moveDown).toBeEnabled()

    await user.click(moveDown)
    await waitFor(() => {
      expect(reorderWorkspaces).toHaveBeenCalledExactlyOnceWith(['work-id', 'legacy'])
    })
    const links = screen.getAllByRole('link')
    expect(links[0]).toHaveTextContent('Work')
    expect(links[1]).toHaveTextContent('Personal')
  })

  it('locks renaming and reordering in fixed deployments', async () => {
    vi.stubEnv('VITE_WORKSPACES', 'fixed')
    try {
      const user = userEvent.setup()
      setWorkspaces([personal, work])
      renderSection('/settings?tab=workspaces&workspace=personal')
      await user.click(screen.getByRole('button', { name: 'Customize Personal' }))
      expect(screen.getByLabelText('Name')).toHaveAttribute('readonly')
      expect(screen.getByRole('button', { name: 'Move Personal down' })).toBeDisabled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('hides workspace rows, customization, and deletion while only one workspace exists', () => {
    renderSection('/settings?tab=workspaces&workspace=personal', <p>Sync and data controls</p>)

    expect(screen.getByText('Sync and data controls')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Add workspace' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Customize Personal' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete workspace' })).not.toBeInTheDocument()
    expect(screen.queryByText('· sync and data')).not.toBeInTheDocument()
  })

  it('confirms deletion of a second workspace and selects the survivor', async () => {
    const user = userEvent.setup()
    setWorkspaces([personal, work])
    renderSection('/settings?tab=workspaces&workspace=work')
    await screen.findByText('On this device only')
    await screen.findByText('Google Drive · Not connected')

    // Local-only workspace warns that notes exist only on this device.
    await user.click(screen.getByRole('button', { name: 'Customize Personal' }))
    await user.click(screen.getByRole('button', { name: 'Delete workspace' }))
    expect(screen.getByRole('alertdialog')).toHaveTextContent("These notes exist only on this device and can't be recovered")
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    // Disconnected cloud workspace warns that it may not be fully synced.
    await user.click(screen.getByRole('button', { name: 'Customize Work' }))
    await user.click(screen.getByRole('button', { name: 'Delete workspace' }))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent("This workspace may not be fully synced. Local notes on this device will be removed and can't be recovered")
    expect(dialog).toHaveTextContent('Export it from Data first')
    expect(dialog).not.toHaveTextContent('Cloud files in Dropbox or Google Drive stay untouched')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(deleteWorkspace).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Delete workspace' }))
    await user.click(screen.getByRole('button', { name: 'Delete from this device' }))
    await waitFor(() => {
      expect(deleteWorkspace).toHaveBeenCalledExactlyOnceWith('work-id')
    })
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('workspace=personal')
    })
    expect(screen.getByRole('button', { name: 'Add workspace' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Customize Personal' })).not.toBeInTheDocument()
  })

  it('selects another workspace for the cards below without switching the Timeline', async () => {
    const user = userEvent.setup()
    setWorkspaces([personal, work])
    renderSection(
      '/settings?tab=workspaces&workspace=personal',
      <p>Sync and data controls</p>,
    )

    expect(await screen.findByText('On this device only')).toBeVisible()
    expect(await screen.findByText('Google Drive · Not connected')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Personal' })).toBeVisible()

    const workLink = screen.getAllByRole('link').find((link) => link.textContent?.includes('Work'))!
    await user.click(workLink)

    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('workspace=work')
    })
    expect(screen.getByRole('heading', { name: 'Work' })).toBeVisible()
    expect(screen.getByText('Sync and data controls')).toBeVisible()
    expect(useWorkspaceStore.getState().activeId).toBe('legacy')
  })

  it('warns and removes a workspace from Agent access before deleting it', async () => {
    const user = userEvent.setup()
    setWorkspaces([personal, work])
    const onBeforeDeleteWorkspace = vi.fn(async () => undefined)
    render(
      <MemoryRouter initialEntries={['/settings?tab=workspaces&workspace=work']}>
        <WorkspacesSection
          selectedWorkspaceId={work.id}
          refreshKey="0"
          isWorkspaceInAgentAccess={(workspaceKey) => workspaceKey === 'work'}
          onBeforeDeleteWorkspace={onBeforeDeleteWorkspace}
        />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole('button', { name: 'Customize Work' }))
    await user.click(screen.getByRole('button', { name: 'Delete workspace' }))
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      '“Work” is included in Agent access',
    )
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'removes it from Agent access',
    )

    await user.click(screen.getByRole('button', { name: 'Delete from this device' }))
    await waitFor(() =>
      expect(onBeforeDeleteWorkspace).toHaveBeenCalledExactlyOnceWith(work),
    )
    await waitFor(() =>
      expect(deleteWorkspace).toHaveBeenCalledExactlyOnceWith('work-id'),
    )
    expect(onBeforeDeleteWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      deleteWorkspace.mock.invocationCallOrder[0],
    )
  })

  it('runs the deletion guard even when the cached view says the workspace is not in Agent access', async () => {
    const user = userEvent.setup()
    setWorkspaces([personal, work])
    const onBeforeDeleteWorkspace = vi.fn(async () => undefined)
    render(
      <MemoryRouter initialEntries={['/settings?tab=workspaces&workspace=work']}>
        <WorkspacesSection
          selectedWorkspaceId={work.id}
          isWorkspaceInAgentAccess={() => false}
          onBeforeDeleteWorkspace={onBeforeDeleteWorkspace}
        />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole('button', { name: 'Customize Work' }))
    await user.click(screen.getByRole('button', { name: 'Delete workspace' }))
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent('included in Agent access')
    await user.click(screen.getByRole('button', { name: 'Delete from this device' }))

    await waitFor(() => expect(onBeforeDeleteWorkspace).toHaveBeenCalledExactlyOnceWith(work))
    await waitFor(() => expect(deleteWorkspace).toHaveBeenCalledExactlyOnceWith('work-id'))
    expect(onBeforeDeleteWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      deleteWorkspace.mock.invocationCallOrder[0],
    )
  })

  it('keeps the workspace when removing its Agent access fails before deletion', async () => {
    const user = userEvent.setup()
    setWorkspaces([personal, work])
    const onBeforeDeleteWorkspace = vi.fn(async () => {
      throw new Error('Agent access could not be updated. The workspace was not deleted.')
    })
    render(
      <MemoryRouter initialEntries={['/settings?tab=workspaces&workspace=work']}>
        <WorkspacesSection
          selectedWorkspaceId={work.id}
          isWorkspaceInAgentAccess={(workspaceKey) => workspaceKey === 'work'}
          onBeforeDeleteWorkspace={onBeforeDeleteWorkspace}
        />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole('button', { name: 'Customize Work' }))
    await user.click(screen.getByRole('button', { name: 'Delete workspace' }))
    await user.click(screen.getByRole('button', { name: 'Delete from this device' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Agent access could not be updated. The workspace was not deleted.',
    )
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().registry?.workspaces).toHaveLength(2)
  })
})
