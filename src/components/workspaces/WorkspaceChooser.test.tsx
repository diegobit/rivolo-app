import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspaceStore } from '../../lib/workspaceRuntime'
import type { WorkspaceRecord, WorkspaceRegistry } from '../../lib/workspaceRegistry'
import WorkspaceChooser, { WorkspaceTitleBadge } from './WorkspaceChooser'

const alpha: WorkspaceRecord = {
  id: 'legacy',
  key: 'personal',
  name: 'Studio',
  color: 'purple',
  icon: 'compass',
  createdAt: 0,
}

const beta: WorkspaceRecord = {
  id: 'work-id',
  key: 'work',
  name: 'Work',
  color: 'green',
  icon: 'briefcase',
  createdAt: 1,
}

const registryOf = (workspaces: WorkspaceRecord[]): WorkspaceRegistry => ({ version: 2, workspaces })

const selectView = vi.fn(async (view: string) => {
  useWorkspaceStore.setState({ view })
  return true
})

const renderChooser = (props: Partial<Parameters<typeof WorkspaceChooser>[0]> = {}) =>
  render(
    <MemoryRouter>
      <div className="relative">
        <WorkspaceChooser narrow={false} shortcutEnabled {...props} />
      </div>
    </MemoryRouter>,
  )

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
  useWorkspaceStore.setState({
    status: 'ready',
    registry: registryOf([alpha, beta]),
    view: alpha.id,
    activeId: alpha.id,
    switching: false,
    error: null,
    selectView,
  })
})

afterEach(() => {
  selectView.mockClear()
})

describe('WorkspaceChooser', () => {
  it('renders custom names, colours and icons plus the read-only All option', async () => {
    renderChooser()
    const trigger = screen.getByRole('button', { name: 'Change workspace · Studio' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger.querySelector('.workspace-badge')).toHaveAttribute('data-tone', 'purple')
    expect(trigger.querySelector('.workspace-badge')).toHaveAttribute('data-icon', 'compass')

    await userEvent.click(trigger)
    const menu = screen.getByRole('menu', { name: 'Switch workspace' })
    const studio = within(menu).getByRole('menuitemradio', { name: /Studio/ })
    const work = within(menu).getByRole('menuitemradio', { name: /Work/ })
    const all = within(menu).getByRole('menuitemradio', { name: /All/ })
    expect(studio).toHaveAttribute('aria-checked', 'true')
    expect(work).toHaveAttribute('aria-checked', 'false')
    expect(work).toHaveTextContent('Notes')
    expect(studio).toHaveTextContent('Notes')
    expect(all).toHaveAttribute('aria-checked', 'false')
    expect(all).toHaveTextContent('Both workspaces · read-only')
    expect(work.querySelector('.workspace-badge')).toHaveAttribute('data-tone', 'green')
    expect(work.querySelector('.workspace-badge')).toHaveAttribute('data-icon', 'briefcase')
    expect(all.querySelector('.workspace-badge')).toHaveAttribute('data-icon', 'all')
    const manage = screen.getByRole('menuitem', { name: 'Manage workspaces' })
    expect(manage).toHaveAttribute('href', '/settings?tab=workspaces')
    expect(manage).toHaveAttribute('tabindex', '-1')
  })

  it('switches through the menu and announces the result', async () => {
    renderChooser()
    await userEvent.click(screen.getByRole('button', { name: 'Change workspace · Studio' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: /^All/ }))
    await waitFor(() => expect(selectView).toHaveBeenCalledWith('all'))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Change workspace · All' })).toBeVisible()
    expect(screen.getByText('Showing All, read-only.')).toBeInTheDocument()
  })

  it('closes on an outside click without switching', async () => {
    renderChooser()
    await userEvent.click(screen.getByRole('button', { name: 'Change workspace · Studio' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(selectView).not.toHaveBeenCalled()
  })

  it('moves with arrows, closes on Escape without switching, and ignores repeats and composition', async () => {
    renderChooser()
    const trigger = screen.getByRole('button', { name: 'Change workspace · Studio' })

    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true, repeat: true })
    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true, isComposing: true })
    expect(selectView).not.toHaveBeenCalled()

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const studio = await screen.findByRole('menuitemradio', { name: /Studio/ })
    await waitFor(() => expect(studio).toHaveFocus())
    fireEvent.keyDown(studio, { key: 'ArrowUp' })
    expect(screen.getByRole('menuitem', { name: 'Manage workspaces' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Manage workspaces' }), { key: 'ArrowUp' })
    expect(screen.getByRole('menuitemradio', { name: /All/ })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitemradio', { name: /All/ }), { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: 'Manage workspaces' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Manage workspaces' }), { key: 'ArrowDown' })
    expect(studio).toHaveFocus()
    fireEvent.keyDown(studio, { key: 'End' })
    expect(screen.getByRole('menuitem', { name: 'Manage workspaces' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Manage workspaces' }), { key: 'Home' })
    expect(studio).toHaveFocus()

    fireEvent.keyDown(studio, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(selectView).not.toHaveBeenCalled()

    // The menu is a single Tab stop: Tab moves on and closes it.
    fireEvent.click(trigger)
    const reopened = await screen.findByRole('menuitemradio', { name: /Studio/ })
    expect(screen.getByRole('menuitemradio', { name: /Work/ })).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(reopened, { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('switches directly between the two workspaces with the keyboard shortcut', async () => {
    renderChooser()
    const shortcut = { key: 'S', ctrlKey: true, shiftKey: true }

    fireEvent.keyDown(window, shortcut)
    await waitFor(() => expect(selectView).toHaveBeenCalledWith(beta.id))
    expect(screen.queryByRole('menu')).toBeNull()
    await screen.findByRole('button', { name: 'Change workspace · Work' })
    expect(screen.getByText('Showing Work.')).toBeInTheDocument()

    fireEvent.keyDown(window, shortcut)
    await waitFor(() => expect(selectView).toHaveBeenLastCalledWith(alpha.id))
    await screen.findByRole('button', { name: 'Change workspace · Studio' })
  })

  it('opens the primary workspace from All with the shortcut, skipping All', async () => {
    useWorkspaceStore.setState({ view: 'all' })
    renderChooser()
    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(selectView).toHaveBeenCalledWith(alpha.id))
    expect(selectView).not.toHaveBeenCalledWith('all')
  })

  it('ignores the shortcut while a dialog owns the keyboard', () => {
    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    document.body.appendChild(dialog)
    try {
      renderChooser()
      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true })
      expect(selectView).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }
  })

  it('is hidden when only one workspace exists', () => {
    useWorkspaceStore.setState({ registry: registryOf([alpha]) })
    renderChooser()
    expect(screen.queryByRole('button', { name: /^Change workspace/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('renders a static title badge aligned with the chooser in Settings', () => {
    render(<WorkspaceTitleBadge view={beta.id} registry={registryOf([alpha, beta])} />)
    const badge = screen.getByRole('img', { name: 'Work' })
    expect(badge.querySelector('.workspace-badge')).toHaveAttribute('data-tone', 'green')
    expect(badge.querySelector('.workspace-badge')).toHaveAttribute('data-icon', 'briefcase')
  })

  it('opens a mobile dialog anchored to the trigger, locks scroll and closes on Escape', async () => {
    const onMobileMenuOpenChange = vi.fn()
    renderChooser({ narrow: true, onMobileMenuOpenChange })
    const trigger = screen.getByRole('button', { name: 'Change workspace · Studio' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')

    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: 'Switch workspace' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    await waitFor(() => expect(onMobileMenuOpenChange).toHaveBeenCalledWith(true))
    expect(document.documentElement.style.overflow).toBe('hidden')
    const studio = within(dialog).getByRole('menuitemradio', { name: /Studio/ })
    await waitFor(() => expect(studio).toHaveFocus())

    fireEvent.keyDown(studio, { key: 'ArrowDown' })
    expect(within(dialog).getByRole('menuitemradio', { name: /Work/ })).toHaveFocus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Switch workspace' })).toBeNull()
    await waitFor(() => expect(trigger).toHaveFocus())
    await waitFor(() => expect(onMobileMenuOpenChange).toHaveBeenLastCalledWith(false))
    await waitFor(() => expect(document.documentElement.style.overflow).toBe(''))
    expect(selectView).not.toHaveBeenCalled()
  })

  it('closes the mobile dialog when the backdrop is tapped', async () => {
    renderChooser({ narrow: true })
    await userEvent.click(screen.getByRole('button', { name: 'Change workspace · Studio' }))
    const dialog = await screen.findByRole('dialog', { name: 'Switch workspace' })
    const backdrop = dialog.parentElement?.querySelector('[aria-hidden="true"]')
    expect(backdrop).not.toBeNull()
    fireEvent.click(backdrop!)
    expect(screen.queryByRole('dialog', { name: 'Switch workspace' })).toBeNull()
  })
})
