import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { useWorkspaceStore } from '../../lib/workspaceRuntime'
import WorkspacesSection from './WorkspacesSection'

const selectView = vi.fn(async () => true)
const updatePersonalColor = vi.fn(async () => undefined)

beforeEach(() => {
  selectView.mockClear()
  updatePersonalColor.mockClear()
  useWorkspaceStore.setState({
    status: 'ready',
    registry: { version: 1, legacyRole: 'personal', secondaryId: 'team-id', personalColor: 'green' },
    view: 'personal',
    activeId: 'legacy',
    switching: false,
    selectView,
    updatePersonalColor,
  })
})

it('opens the shown workspace, switches from the other row, and saves the Personal colour', async () => {
  render(<WorkspacesSection refreshKey={0}><p>Sync controls</p></WorkspacesSection>)

  const personal = screen.getByRole('button', { name: /Personal/ })
  const team = screen.getByRole('button', { name: /Team/ })
  expect(personal).toHaveAttribute('aria-expanded', 'true')
  expect(team).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByText('Sync controls')).toBeInTheDocument()

  const palette = screen.getByRole('group', { name: 'Workspace color' })
  expect(palette.querySelectorAll('input[type="radio"]')).toHaveLength(6)
  expect(screen.getByRole('radio', { name: 'Green' })).toBeChecked()
  fireEvent.click(screen.getByRole('radio', { name: 'Purple' }))
  await waitFor(() => expect(updatePersonalColor).toHaveBeenCalledWith('purple'))

  fireEvent.click(team)
  expect(selectView).toHaveBeenCalledWith('team')
})

it('asks people viewing All to open a workspace first', () => {
  useWorkspaceStore.setState({ view: 'all' })
  render(<WorkspacesSection refreshKey={0}><p>Sync controls</p></WorkspacesSection>)
  expect(screen.getByText(/You are viewing All, which is read-only/)).toBeInTheDocument()
  expect(screen.queryByText('Sync controls')).toBeNull()
})

it('closes and reopens the shown workspace row without switching workspace', () => {
  render(<WorkspacesSection refreshKey={0}><p>Sync controls</p></WorkspacesSection>)
  const personal = screen.getByRole('button', { name: /Personal/ })

  fireEvent.click(personal)
  expect(personal).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText('Sync controls')).toBeNull()
  // Closing the row is not viewing All.
  expect(screen.queryByText(/You are viewing All/)).toBeNull()
  fireEvent.click(personal)
  expect(personal).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Sync controls')).toBeInTheDocument()
  expect(selectView).not.toHaveBeenCalled()
})

it('reopens a closed row when a banner asks for the sync controls', () => {
  const { rerender } = render(<WorkspacesSection refreshKey={0} openRequest={0}><p>Sync controls</p></WorkspacesSection>)
  const personal = screen.getByRole('button', { name: /Personal/ })
  fireEvent.click(personal)
  expect(screen.queryByText('Sync controls')).toBeNull()
  rerender(<WorkspacesSection refreshKey={0} openRequest={1}><p>Sync controls</p></WorkspacesSection>)
  expect(personal).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Sync controls')).toBeInTheDocument()
})
