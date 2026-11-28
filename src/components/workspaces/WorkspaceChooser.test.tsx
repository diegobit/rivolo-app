import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useWorkspaceStore, type WorkspaceView } from '../../lib/workspaceRuntime'
import WorkspaceChooser from './WorkspaceChooser'

const selectView = vi.fn(async (view: WorkspaceView) => {
  useWorkspaceStore.setState({ view })
  return true
})

beforeEach(() => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
  useWorkspaceStore.setState({
    status: 'ready',
    registry: { version: 1, legacyRole: 'personal', secondaryId: 'team-id', personalColor: 'teal' },
    view: 'personal',
    activeId: 'legacy',
    switching: false,
    selectView,
  })
})

afterEach(() => {
  selectView.mockClear()
})

const pressShortcut = () => fireEvent.keyDown(window, { key: '>', code: 'Period', ctrlKey: true, shiftKey: true })

it('opens from the shortcut on the current workspace and chooses by number', async () => {
  render(<WorkspaceChooser identity="ait" narrow={false} shortcutEnabled />)
  const trigger = screen.getByRole('button', { name: 'Change workspace · Personal' })

  act(() => { pressShortcut() })
  const personal = await screen.findByRole('menuitemradio', { name: /Personal/ })
  await waitFor(() => expect(personal).toHaveFocus())
  expect(personal).toHaveAttribute('aria-checked', 'true')
  expect(trigger).toHaveAttribute('aria-expanded', 'true')

  fireEvent.keyDown(personal, { key: '2' })
  await waitFor(() => expect(selectView).toHaveBeenCalledWith('team'))
  expect(screen.queryByRole('menu')).toBeNull()
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(await screen.findByRole('button', { name: 'Change workspace · Team' })).toBe(trigger)
})

it('moves with arrows, closes on Escape without switching, and ignores repeats and composition', async () => {
  render(<WorkspaceChooser identity="rivolo" narrow={false} shortcutEnabled />)
  const trigger = screen.getByRole('button', { name: 'Change workspace · Personal' })

  fireEvent.keyDown(window, { key: '>', code: 'Period', ctrlKey: true, shiftKey: true, repeat: true })
  fireEvent.keyDown(window, { key: '>', code: 'Period', ctrlKey: true, shiftKey: true, isComposing: true })
  expect(screen.queryByRole('menu')).toBeNull()

  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  const personal = await screen.findByRole('menuitemradio', { name: /Personal/ })
  await waitFor(() => expect(personal).toHaveFocus())
  fireEvent.keyDown(personal, { key: 'ArrowUp' })
  expect(screen.getByRole('menuitemradio', { name: /All/ })).toHaveFocus()

  fireEvent.keyDown(screen.getByRole('menuitemradio', { name: /All/ }), { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(selectView).not.toHaveBeenCalled()

  // The menu is a single Tab stop: Tab moves on and closes it.
  fireEvent.click(trigger)
  const reopened = await screen.findByRole('menuitemradio', { name: /Personal/ })
  expect(screen.getByRole('menuitemradio', { name: /Team/ })).toHaveAttribute('tabindex', '-1')
  fireEvent.keyDown(reopened, { key: 'Tab' })
  expect(screen.queryByRole('menu')).toBeNull()
})

it('asks once where an existing notebook belongs before offering the workspaces', async () => {
  const assignLegacyRole = vi.fn(async () => {
    useWorkspaceStore.setState({ status: 'ready', view: 'team' })
  })
  useWorkspaceStore.setState({ status: 'needs-role', registry: null, assignLegacyRole })
  const onSheetOpenChange = vi.fn()
  render(<WorkspaceChooser identity="ait" narrow shortcutEnabled existingNotebook="OneDrive · /AIT/Team" onSheetOpenChange={onSheetOpenChange} />)

  fireEvent.click(screen.getByRole('button', { name: 'Set up workspaces' }))
  const dialog = await screen.findByRole('dialog', { name: 'Set up workspaces' })
  expect(dialog).toHaveTextContent('Your current notes and their sync stay as they are.')
  expect(dialog).toHaveTextContent('Current notebook: OneDrive · /AIT/Team')
  expect(onSheetOpenChange).toHaveBeenLastCalledWith(true)

  // The sheet is modal: Tab from the last choice returns to the first.
  const [personalChoice, teamChoice] = [screen.getByRole('button', { name: 'Personal' }), screen.getByRole('button', { name: 'Team' })]
  teamChoice.focus()
  fireEvent.keyDown(teamChoice, { key: 'Tab' })
  expect(personalChoice).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: 'Team' }))

  await waitFor(() => expect(assignLegacyRole).toHaveBeenCalledWith('team'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button', { name: 'Change workspace · Team' })).toBeInTheDocument()
})

it('lets a desktop keyboard reach both choices in the role prompt', async () => {
  const assignLegacyRole = vi.fn(async () => {
    useWorkspaceStore.setState({ status: 'ready', view: 'team' })
  })
  useWorkspaceStore.setState({ status: 'needs-role', registry: null, assignLegacyRole })
  render(<WorkspaceChooser identity="ait" narrow={false} shortcutEnabled />)

  fireEvent.click(screen.getByRole('button', { name: 'Set up workspaces' }))
  const dialog = await screen.findByRole('dialog', { name: 'Set up workspaces' })
  const personalChoice = screen.getByRole('button', { name: 'Personal' })
  await waitFor(() => expect(personalChoice).toHaveFocus())

  // Tab moves to Team inside the prompt instead of closing it.
  const teamChoice = screen.getByRole('button', { name: 'Team' })
  fireEvent.keyDown(personalChoice, { key: 'Tab' })
  teamChoice.focus()
  expect(dialog).toBeInTheDocument()
  fireEvent.keyDown(teamChoice, { key: 'Tab' })
  expect(personalChoice).toHaveFocus()
  fireEvent.click(teamChoice)
  await waitFor(() => expect(assignLegacyRole).toHaveBeenCalledWith('team'))
})
