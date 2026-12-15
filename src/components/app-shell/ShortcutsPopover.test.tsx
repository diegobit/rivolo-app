import { fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ShortcutsPopover from './ShortcutsPopover'

const renderPopover = (showShortcuts: boolean, onToggle = vi.fn(), showWorkspaceShortcut = false) => {
  render(
    <ShortcutsPopover
      shortcutsRef={createRef<HTMLDivElement>()}
      showShortcuts={showShortcuts}
      onToggle={onToggle}
      buttonClassName="test-button"
      showWorkspaceShortcut={showWorkspaceShortcut}
    />,
  )
  return onToggle
}

describe('ShortcutsPopover', () => {
  it('exposes its open state and dialog semantics', () => {
    renderPopover(true)

    expect(screen.getByRole('button', { name: 'Shortcuts' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Shortcuts' })).toHaveAttribute(
      'aria-haspopup',
      'dialog',
    )
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument()
  })

  it('closes with Escape and returns focus to its trigger', () => {
    const onToggle = renderPopover(true)
    const trigger = screen.getByRole('button', { name: 'Shortcuts' })

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onToggle).toHaveBeenCalledOnce()
    expect(trigger).toHaveFocus()
  })

  it('marks Escape as handled so other listeners can skip it', () => {
    renderPopover(true)

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    const stopSpy = vi.spyOn(event, 'stopPropagation')
    window.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(stopSpy).toHaveBeenCalled()
  })

  it('can be opened from the keyboard', async () => {
    const onToggle = renderPopover(false)
    const trigger = screen.getByRole('button', { name: 'Shortcuts' })

    trigger.focus()
    await userEvent.keyboard('{Enter}')

    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('renders todo markers help text without touchscreen instructions', () => {
    renderPopover(true)

    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
    expect(dialog).toHaveTextContent(
      'Todo markers: [ ] open, [x] completed, [-] cancelled.',
    )
    expect(dialog).toHaveTextContent(
      'Click to complete or reopen; right-click to cancel or reopen.',
    )
    expect(dialog.textContent).not.toMatch(/touch\s*screen/i)
  })

  it('shows Switch workspace instead of Show/hide chat only when workspace chrome is visible', () => {
    const view = render(
      <ShortcutsPopover
        shortcutsRef={createRef<HTMLDivElement>()}
        showShortcuts
        onToggle={vi.fn()}
        buttonClassName="test-button"
        showWorkspaceShortcut={false}
      />,
    )
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveTextContent('Show/hide chat')
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Switch workspace')
    view.unmount()

    render(
      <ShortcutsPopover
        shortcutsRef={createRef<HTMLDivElement>()}
        showShortcuts
        onToggle={vi.fn()}
        buttonClassName="test-button"
        showWorkspaceShortcut
      />,
    )
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveTextContent('Switch workspace')
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Show/hide chat')
  })
})
