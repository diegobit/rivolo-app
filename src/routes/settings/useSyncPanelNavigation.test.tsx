import { act, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { useSyncPanelNavigation } from './useSyncPanelNavigation'

describe('sync notification navigation', () => {
  it('waits for settings to load, selects Google Drive from the link, and allows subsequent manual choices', () => {
    const { result, rerender } = renderHook(({ ready }) => useSyncPanelNavigation('dropbox', ready), {
      initialProps: { ready: false },
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/settings?tab=workspaces&syncProvider=google-drive#settings-sync']}>
          {children}
        </MemoryRouter>
      ),
    })
    expect(result.current.openRequest).toBe(0)
    rerender({ ready: true })
    expect(result.current.provider).toBe('google-drive')
    expect(result.current.openRequest).toBe(1)
    act(() => result.current.selectProvider('dropbox'))
    expect(result.current.provider).toBe('dropbox')
    act(() => result.current.openPanel('google-drive'))
    expect(result.current.provider).toBe('google-drive')
    expect(result.current.openRequest).toBe(2)
  })

  it('opens the active provider for legacy links', () => {
    const { result } = renderHook(() => useSyncPanelNavigation('google-drive', true), {
      wrapper: ({ children }) => <MemoryRouter initialEntries={['/settings#settings-sync']}>{children}</MemoryRouter>,
    })
    expect(result.current.provider).toBe('google-drive')
    expect(result.current.openRequest).toBe(1)
  })

  it('ignores unsupported providers and keeps the default provider', () => {
    const { result } = renderHook(() => useSyncPanelNavigation(null, true), {
      wrapper: ({ children }) => <MemoryRouter initialEntries={['/settings?syncProvider=onedrive#settings-sync']}>{children}</MemoryRouter>,
    })
    expect(result.current.provider).toBe('dropbox')
    expect(result.current.openRequest).toBe(1)
  })
})
