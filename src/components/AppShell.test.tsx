import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TIMELINE_NEW_CHAT_EVENT } from '../lib/timelineEvents'
import { useWorkspaceStore } from '../lib/workspaceRuntime'
import type { WorkspaceRecord } from '../lib/workspaceRegistry'
import AppShell from './AppShell'

const personalWorkspace: WorkspaceRecord = {
  id: 'legacy', key: 'personal', name: 'Personal', color: 'blue', icon: 'book', createdAt: 0,
}
const workWorkspace: WorkspaceRecord = {
  id: 'work-id', key: 'work', name: 'Work', color: 'green', icon: 'briefcase', createdAt: 1,
}

const setWorkspaces = (workspaces: WorkspaceRecord[], overrides: { view?: string; activeId?: string } = {}) => {
  useWorkspaceStore.setState({
    status: 'ready',
    registry: { version: 2, workspaces },
    view: overrides.view ?? workspaces[0].id,
    activeId: overrides.activeId ?? overrides.view ?? workspaces[0].id,
    switching: false,
    error: null,
    initialize: vi.fn().mockResolvedValue(undefined),
    selectView: vi.fn(async (view: string) => {
      useWorkspaceStore.setState({ view })
      return true
    }),
  })
}

const stores = vi.hoisted(() => ({
  settings: {
    loadSettings: vi.fn().mockResolvedValue(undefined),
    provider: 'gemini',
    providerSettings: {},
    llmSecrets: {} as Record<string, { apiKey?: string }>,
    dismissedSetupNotices: { ai: false, sync: false },
    dismissSetupNotice: vi.fn().mockResolvedValue(undefined),
    themePreference: 'system' as 'system' | 'light' | 'dark',
    updateThemePreference: vi.fn().mockResolvedValue(undefined),
    wallpaper: 'thoughts-light',
  },
  days: {
    loaded: true,
    loading: false,
    days: [{}],
  },
  sync: {
    loadState: vi.fn().mockResolvedValue(undefined),
    activeProvider: null as string | null,
    status: {
      connected: false,
      targetName: null,
      localDirty: false,
    },
    syncing: false,
    syncOperation: null,
    syncAttention: null as { operation: string; message: string; at: number } | null,
  },
  tabSync: { isPrimary: false, databaseStale: true },
  ui: {
    mode: 'timeline',
    setMode: vi.fn(),
    chatPanelOpen: false,
    setChatPanelOpen: vi.fn(),
    chatMessageCount: 0,
    timelineEmpty: null as boolean | null,
    setTimelineEmpty: vi.fn(),
    setMenuAttentionCount: vi.fn(),
  },
  viewport: {
    isNarrow: false,
  },
}))

vi.mock('../store/useSettingsStore', () => ({
  useSettingsStore: (selector: (state: typeof stores.settings) => unknown) => selector(stores.settings),
}))
vi.mock('../store/useDaysStore', () => ({
  useDaysStore: (selector: (state: typeof stores.days) => unknown) => selector(stores.days),
}))
vi.mock('../store/useSyncStore', () => ({
  useSyncStore: (selector: (state: typeof stores.sync) => unknown) => selector(stores.sync),
}))
vi.mock('../store/useUIStore', () => ({
  useUIStore: (selector: (state: typeof stores.ui) => unknown) => selector(stores.ui),
}))
vi.mock('../hooks/useIsNarrowViewport', () => ({ useIsNarrowViewport: () => stores.viewport.isNarrow }))
vi.mock('../hooks/useKeyboardOffsetCssVar', () => ({ useKeyboardOffsetCssVar: vi.fn() }))
vi.mock('../hooks/useTabSyncState', () => ({
  useTabSyncState: () => stores.tabSync,
}))
vi.mock('../hooks/useDatabaseLifecycle', () => ({ useDatabaseLifecycle: vi.fn() }))
vi.mock('./app-shell/useAutoSync', () => ({ useAutoSync: vi.fn() }))
vi.mock('./app-shell/ShortcutsPopover', () => ({
  default: ({ shortcutsRef }: { shortcutsRef: { current: HTMLDivElement | null } }) => (
    <div ref={shortcutsRef}>
      <button type="button" aria-label="Shortcuts">
        ?
      </button>
    </div>
  ),
}))

const installMatchMedia = (matches: boolean) => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

const getHeaderSlots = () => {
  const logo = screen.getByRole('link', { name: 'Home' })
  const left = logo.previousElementSibling
  const right = logo.nextElementSibling

  if (!(left instanceof HTMLElement) || !(right instanceof HTMLElement)) {
    throw new Error('Header slots could not be resolved')
  }

  return { left, right }
}

describe('AppShell attention and stale tab states', () => {
  beforeEach(() => {
    installMatchMedia(false)
    setWorkspaces([personalWorkspace])
    document.head.innerHTML = '<meta name="theme-color" content="#ffffff" />'
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-theme-preference')
    stores.tabSync = { isPrimary: false, databaseStale: true }
    stores.settings.llmSecrets = {}
    stores.settings.dismissedSetupNotices = { ai: false, sync: false }
    stores.settings.dismissSetupNotice.mockClear()
    stores.settings.themePreference = 'system'
    stores.settings.updateThemePreference.mockClear()
    stores.days = { loaded: true, loading: false, days: [{}] }
    stores.sync.activeProvider = null
    stores.sync.status.connected = false
    stores.sync.status.daily = false
    stores.sync.syncAttention = null
    stores.ui.mode = 'timeline'
    stores.ui.chatPanelOpen = false
    stores.ui.chatMessageCount = 0
    stores.ui.timelineEmpty = null
    stores.ui.setMode.mockClear()
    stores.viewport.isNarrow = false
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('briefly speeds up the logo current on logo click', () => {
    vi.useFakeTimers()
    stores.tabSync = { isPrimary: true, databaseStale: false }
    const scrollTo = vi.fn()
    vi.stubGlobal('scrollTo', scrollTo)

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />} />
        </Routes>
      </MemoryRouter>,
    )

    const homeLink = screen.getByRole('link', { name: 'Home' })
    expect(homeLink).not.toHaveClass('logo-current-fast')

    fireEvent.click(homeLink)

    expect(homeLink).toHaveClass('logo-current-fast')
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: 'smooth' })

    act(() => vi.advanceTimersByTime(899))
    expect(homeLink).toHaveClass('logo-current-fast')

    act(() => vi.advanceTimersByTime(1))
    expect(homeLink).not.toHaveClass('logo-current-fast')
  })

  it('keeps the read-only notice actionable outside the inert main surface', () => {
    stores.tabSync = { isPrimary: false, databaseStale: true }
    stores.sync.syncAttention = null
    const { container } = render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route path="settings" element={<button type="button">Unsafe action</button>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    const main = container.querySelector('main')
    const notice = screen.getByRole('status')
    expect(main).toHaveAttribute('inert')
    expect(notice).toHaveTextContent('This tab is read-only')
    expect(notice).toHaveTextContent('Another tab saved newer changes. Reload to continue editing.')
    expect(notice.closest('main')).toBeNull()
    expect(notice.closest('[inert]')).toBeNull()
    const reload = within(notice).getByRole('button', { name: 'Reload stale tab' })
    expect(reload).toBeVisible()
    expect(reload).toHaveTextContent(/^Reload$/)
  })

  it('puts a sync issue in the unified attention popover', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.settings.llmSecrets = { gemini: { apiKey: 'test-key' } }
    stores.sync.activeProvider = 'google-drive'
    stores.sync.status.connected = true
    stores.sync.syncAttention = {
      operation: 'push',
      message: 'Google Drive changed remotely.',
      at: 0,
    }
    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />} />
        </Routes>
      </MemoryRouter>,
    )

    const indicator = screen.getByRole('button', { name: '1 item needs attention' })
    expect(indicator).toBeVisible()
    await userEvent.click(indicator)
    expect(screen.getByRole('dialog', { name: 'Items needing attention' })).toBeVisible()
    expect(screen.getByRole('link', { name: /Sync needs attention/ })).toHaveAttribute(
      'href',
      '/settings?tab=workspaces&syncProvider=google-drive#settings-sync',
    )
  })

  // A lost sign-in keeps the provider chosen and records no sync error, so the
  // shell reads it from the stored status; it must survive a reload.
  it('warns when the chosen provider is no longer signed in', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.settings.llmSecrets = { gemini: { apiKey: 'test-key' } }
    stores.sync.activeProvider = 'dropbox'
    stores.sync.status.connected = false
    const app = <MemoryRouter initialEntries={['/']}><Routes><Route path="/" element={<AppShell />} /></Routes></MemoryRouter>
    const { rerender } = render(app)

    await userEvent.click(screen.getByRole('button', { name: '1 item needs attention' }))
    expect(screen.getByRole('link', { name: /Dropbox is disconnected/ })).toHaveAttribute(
      'href', '/settings?tab=workspaces&syncProvider=dropbox#settings-sync',
    )
    stores.sync.status.connected = true
    rerender(<MemoryRouter initialEntries={['/']}><Routes><Route path="/" element={<AppShell />} /></Routes></MemoryRouter>)
    expect(screen.queryByRole('link', { name: /is disconnected/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '1 item needs attention' })).not.toBeInTheDocument()
  })

  it('shows and individually dismisses both new-user setup notices on Timeline', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />} />
        </Routes>
      </MemoryRouter>,
    )

    const indicator = await screen.findByRole('button', { name: '2 items need attention' })
    await userEvent.click(indicator)

    expect(screen.getByRole('link', { name: /AI assistant isn't set up/ })).toHaveAttribute(
      'href',
      '/settings#settings-ai',
    )
    expect(screen.getByRole('link', { name: /Cloud sync is off/ })).toHaveAttribute(
      'href',
      '/settings?tab=workspaces#settings-sync',
    )

    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Items needing attention' })).not.toBeInTheDocument()
    expect(indicator).toHaveFocus()

    await userEvent.click(indicator)
    await userEvent.click(screen.getByRole('button', { name: "Dismiss AI assistant isn't set up" }))
    expect(stores.settings.dismissSetupNotice).toHaveBeenCalledExactlyOnceWith('ai')
  })

  it('does not show setup attention on the Settings page', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route path="settings" element={<div>Settings content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('Settings content')).toBeVisible()
    expect(screen.queryByRole('button', { name: '2 items need attention' })).not.toBeInTheDocument()
  })

  it('applies the resolved system theme and runtime theme color', async () => {
    installMatchMedia(true)
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.settings.themePreference = 'system'

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route path="settings" element={<div>Settings content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    await act(async () => undefined)
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
    expect(document.documentElement).toHaveAttribute('data-theme-preference', 'system')
    expect(document.querySelector("meta[name='theme-color']")).toHaveAttribute('content', '#05070b')
  })

  it('shows the current theme state and cycles the header theme button', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    const renderSettingsShell = () => (
      <MemoryRouter initialEntries={['/privacy']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route path="privacy" element={<div>Privacy content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    )
    const { rerender } = render(renderSettingsShell())

    const systemThemeButton = screen.getByRole('button', { name: 'Theme: System' })
    expect(systemThemeButton.querySelector('img')).toHaveAttribute('src', '/sun-horizon.svg')

    await userEvent.click(systemThemeButton)
    expect(stores.settings.updateThemePreference).toHaveBeenCalledExactlyOnceWith('light')

    stores.settings.updateThemePreference.mockClear()
    stores.settings.themePreference = 'light'
    rerender(renderSettingsShell())
    await userEvent.click(screen.getByRole('button', { name: 'Theme: Light' }))
    expect(stores.settings.updateThemePreference).toHaveBeenCalledExactlyOnceWith('dark')

    stores.settings.updateThemePreference.mockClear()
    stores.settings.themePreference = 'dark'
    rerender(renderSettingsShell())
    await userEvent.click(screen.getByRole('button', { name: 'Theme: Dark' }))
    expect(stores.settings.updateThemePreference).toHaveBeenCalledExactlyOnceWith('system')
  })

  it.each(['chat', 'search'] as const)('shows the menu button and no header controls in %s mode', (mode) => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.settings.llmSecrets = { gemini: { apiKey: 'test-key' } }
    stores.sync.activeProvider = 'google-drive'
    stores.sync.status.connected = true
    stores.viewport.isNarrow = true
    stores.ui.mode = mode

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    // The top bar keeps the brand but has no controls: they live in the menu.
    expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Theme: System' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Shortcuts' })).not.toBeInTheDocument()
    // The brand is in the shell header whenever the full-screen chat is not up
    // (with no messages there is no overlay, even in chat mode).
    expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument()
    expect(screen.getByRole('main')).toHaveClass('pt-0')
    expect(screen.getByRole('main')).toHaveStyle({ paddingBottom: 'var(--mobile-home-bottom-clearance)' })
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Menu' })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Switch to/ })).not.toBeInTheDocument()
    expect(document.querySelector('#bottom-tray')).toBeInTheDocument()
  })

  it('moves a phone out of the plain timeline mode, which has no controls there', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    stores.ui.mode = 'timeline'

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    expect(stores.ui.setMode).toHaveBeenCalledWith('chat')
  })

  it('hands the brand to the full-screen chat overlay when a thread is up', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    stores.ui.chatPanelOpen = true
    stores.ui.chatMessageCount = 1

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.queryByRole('link', { name: 'Home' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Menu' })).toBeVisible()
  })

  it('shows the shell brand on mobile when chat overlay is dismissed to timeline', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    stores.ui.chatPanelOpen = false
    stores.ui.chatMessageCount = 1

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByRole('link', { name: 'Home' })).toBeVisible()
  })

  it('clears the chat from the menu without changing mode', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    stores.ui.mode = 'search'
    stores.ui.chatMessageCount = 2
    const onNewChat = vi.fn()
    window.addEventListener(TIMELINE_NEW_CHAT_EVENT, onNewChat)

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Menu' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clear chat' }))

    expect(stores.ui.setMode).not.toHaveBeenCalled()
    expect(onNewChat).toHaveBeenCalledOnce()

    window.removeEventListener(TIMELINE_NEW_CHAT_EVENT, onNewChat)
  })

  it('keeps the page locked through the menu exit animation, then releases it', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    const view = render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Menu' }))
    await userEvent.click(document.querySelector('.mobile-menu-scrim')!)

    expect(document.querySelector('.mobile-menu-overlay')).toHaveAttribute('data-state', 'closing')
    expect(view.container.querySelector('main')).toHaveAttribute('inert')
    expect(document.documentElement.style.overflow).toBe('hidden')
    expect(document.body.style.overflow).toBe('')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Menu' })).not.toBeInTheDocument())
    await waitFor(() => expect(view.container.querySelector('main')).not.toHaveAttribute('inert'))
    expect(document.documentElement.style.overflow).toBe('')
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveFocus()
  })

  it('releases Menu inert state when the viewport crosses into desktop mode', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    const shell = () => (
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    )
    const view = render(shell())

    await userEvent.click(screen.getByRole('button', { name: 'Menu' }))
    expect(view.container.querySelector('main')).toHaveAttribute('inert')

    stores.viewport.isNarrow = false
    view.rerender(shell())
    await waitFor(() => expect(view.container.querySelector('main')).not.toHaveAttribute('inert'))
  })

  it('keeps the welcome hero clean: the bottom bar fades out with it on mobile', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    document.body.dataset.heroUi = 'true'

    try {
      render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route index element={<div>Timeline content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      )

      // The hero is clean: the row (composer + dock) fades out with it.
      expect(document.querySelector('.bottom-tray-row')).toHaveClass('hero-ui-fade-down')
    } finally {
      delete document.body.dataset.heroUi
    }
  })

  it('offers settings but greys out Clear chat while the chat is empty', async () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    // The brand stays in the shell header; the sheet no longer repeats it.
    expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Menu' }))
    expect(document.querySelector('#mobile-chat-menu img[src="/logo.svg"]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close menu' })).not.toBeInTheDocument()
    expect(document.querySelector('.mobile-menu-grabber')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings')
    expect(screen.getByRole('button', { name: 'Clear chat' })).toBeDisabled()
  })

  it('keeps Menu as its accessible name when the tab needs reloading', async () => {
    stores.viewport.isNarrow = true
    stores.settings.llmSecrets = { gemini: { apiKey: 'test-key' } }
    stores.sync.activeProvider = 'google-drive'
    stores.sync.status.connected = true

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />} />
        </Routes>
      </MemoryRouter>,
    )

    const menuButton = screen.getByRole('button', { name: 'Menu' })
    expect(menuButton).toHaveAccessibleDescription('Reload needed')
    await userEvent.click(menuButton)
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
  })

  it('uses mobile route header slots with back on the left and no theme shortcut', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route path="settings" element={<div>Settings content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    const backLink = screen.getByRole('link', { name: 'Back' })
    const { left, right } = getHeaderSlots()

    expect(left).toContainElement(backLink)
    expect(screen.queryByRole('button', { name: 'Theme: System' })).not.toBeInTheDocument()
    expect(right).toBeEmptyDOMElement()
    expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Shortcuts' })).not.toBeInTheDocument()
  })

  it('keeps desktop home shortcuts, theme, and settings available', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = false

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    const shortcutsButton = screen.getByRole('button', { name: 'Shortcuts' })
    const themeButton = screen.getByRole('button', { name: 'Theme: System' })
    const settingsLink = screen.getByRole('link', { name: 'Settings' })
    const { left, right } = getHeaderSlots()

    expect(left).toContainElement(shortcutsButton)
    expect(right).toContainElement(themeButton)
    expect(right).toContainElement(settingsLink)
  })

  it('hides the theme shortcut on Settings and the settings shortcut away from the timeline', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    const renderShell = (initialEntry: string) => (
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
            <Route path="settings" element={<div>Settings content</div>} />
            <Route path="privacy" element={<div>Privacy content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    )
    let view = render(renderShell('/'))

    expect(screen.getByRole('button', { name: 'Theme: System' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Settings' })).toBeVisible()

    view.unmount()
    view = render(renderShell('/settings'))
    expect(screen.queryByRole('button', { name: 'Theme: System' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()

    view.unmount()
    render(renderShell('/privacy'))
    expect(screen.getByRole('button', { name: 'Theme: System' })).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()
  })

  it('focuses the chat composer when the chat shortcut is pressed while chat is already open', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.ui.mode = 'chat'
    stores.ui.setMode.mockClear()
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')

    const composer = document.createElement('textarea')
    composer.id = 'chat-input'
    document.body.appendChild(composer)

    try {
      render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route index element={<div>Timeline content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      )

      fireEvent.keyDown(window, { key: 'k', metaKey: true })

      expect(stores.ui.setMode).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(composer)
    } finally {
      composer.remove()
    }
  })

  it('toggles the desktop chat card with the sidebar shortcut while it is open', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.ui.mode = 'chat'
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Timeline content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.keyDown(window, { key: 's', metaKey: true, shiftKey: true })

    expect(stores.ui.setMode).toHaveBeenCalledWith('timeline')
  })

  it('delays attention after welcome and hides it immediately when welcome returns', async () => {
    vi.useFakeTimers()
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.days = { loaded: false, loading: true, days: [] }
    const renderHome = () => (
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />} />
        </Routes>
      </MemoryRouter>
    )
    const { rerender } = render(renderHome())

    await act(async () => undefined)
    expect(screen.queryByRole('button', { name: '2 items need attention' })).not.toBeInTheDocument()

    stores.days = { loaded: true, loading: false, days: [] }
    rerender(renderHome())
    expect(screen.queryByRole('button', { name: '2 items need attention' })).not.toBeInTheDocument()

    stores.days = { loaded: true, loading: false, days: [{}] }
    rerender(renderHome())
    expect(screen.queryByRole('button', { name: '2 items need attention' })).not.toBeInTheDocument()

    act(() => vi.advanceTimersByTime(2999))
    expect(screen.queryByRole('button', { name: '2 items need attention' })).not.toBeInTheDocument()

    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByRole('button', { name: '2 items need attention' })).toBeVisible()

    stores.ui.timelineEmpty = true
    rerender(renderHome())
    expect(screen.queryByRole('button', { name: '2 items need attention' })).not.toBeInTheDocument()
  })

  it('coalesces rapid scroll/resize events into a single rAF-scheduled update, preserving scroll-to-today visibility', () => {
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.viewport.isNarrow = true

    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    let scrollY = 0
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => scrollY,
    })

    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.fn((callback: FrameRequestCallback) => {
      rafCallbacks.push(callback)
      return rafCallbacks.length
    })
    vi.stubGlobal('requestAnimationFrame', rafSpy)
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const flushRaf = () => {
      const pending = rafCallbacks.splice(0, rafCallbacks.length)
      pending.forEach((callback) => callback(0))
    }

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div data-scroll-target="today" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )

    const todayTarget = document.querySelector<HTMLElement>("[data-scroll-target='today']")
    if (!todayTarget) throw new Error('today target not rendered')
    const rectSpy = vi.spyOn(todayTarget, 'getBoundingClientRect').mockReturnValue({
      top: -2000,
      bottom: -1990,
      left: 0,
      right: 0,
      width: 0,
      height: 10,
      x: 0,
      y: -2000,
      toJSON: () => undefined,
    } as DOMRect)

    rafSpy.mockClear()
    rectSpy.mockClear()

    scrollY = 3000
    fireEvent.scroll(window)
    fireEvent.scroll(window)
    fireEvent.resize(window)

    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(rectSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Scroll to Today' })).not.toBeInTheDocument()

    act(() => flushRaf())

    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Scroll to Today' })).toBeInTheDocument()

    rafSpy.mockClear()
    rectSpy.mockClear()
    scrollY = 0
    fireEvent.scroll(window)
    act(() => flushRaf())

    expect(screen.queryByRole('button', { name: 'Scroll to Today' })).not.toBeInTheDocument()
  })
})

describe('AppShell launcher mode buttons', () => {
  const renderHome = () => (
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<AppShell />}>
          <Route index element={<div>Timeline content</div>} />
        </Route>
      </Routes>
    </MemoryRouter>
  )

  beforeEach(() => {
    installMatchMedia(false)
    setWorkspaces([personalWorkspace])
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.days = { loaded: true, loading: false, days: [{}] }
    stores.settings.dismissedSetupNotices = { ai: true, sync: true }
    stores.settings.llmSecrets = { gemini: { apiKey: 'test-key' } }
    stores.sync.activeProvider = 'google-drive'
    stores.sync.status.connected = true
    stores.ui.mode = 'timeline'
    stores.ui.chatPanelOpen = false
    stores.ui.chatMessageCount = 0
    stores.ui.timelineEmpty = null
    stores.viewport.isNarrow = false
    stores.ui.setMode.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('opens chat or search from the desktop launcher buttons', () => {
    // BottomTrayRow is mocked here; the real launcher order is covered in its own tests.
    render(renderHome())

    const buttons = [
      screen.getByRole('button', { name: 'Search' }),
      screen.getByRole('button', { name: 'Chat' }),
    ]
    // Desktop launchers carry visible labels that match their accessible names.
    expect(buttons[0]).toHaveTextContent('Search')
    expect(buttons[1]).toHaveTextContent('Chat')
    expect(buttons[0]).toHaveAttribute('type', 'button')
    expect(buttons[1]).toHaveAttribute('type', 'button')
    expect(buttons[0]).not.toHaveAttribute('aria-controls')
    expect(buttons[1]).not.toHaveAttribute('aria-controls')
    expect(buttons[0]).toHaveAttribute('aria-expanded', 'false')
    expect(buttons[1]).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(stores.ui.setMode).toHaveBeenCalledExactlyOnceWith('search')

    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))
    expect(stores.ui.setMode).toHaveBeenLastCalledWith('chat')
    expect(stores.ui.setMode).toHaveBeenCalledTimes(2)
  })

  it('clicking the lens while the search card is open returns to the timeline', () => {
    stores.ui.mode = 'search'
    render(renderHome())

    const searchBtn = screen.getByRole('button', { name: 'Hide search' })
    expect(searchBtn).toHaveAttribute('aria-expanded', 'true')
    expect(searchBtn).toHaveAttribute('aria-controls', 'desktop-search-card')
    fireEvent.click(searchBtn)

    expect(stores.ui.setMode).toHaveBeenCalledExactlyOnceWith('timeline')
  })

  it('clicking the AI button while the chat card is open returns to the timeline', () => {
    stores.ui.mode = 'chat'
    render(renderHome())

    const chatBtn = screen.getByRole('button', { name: 'Hide chat' })
    expect(chatBtn).toHaveAttribute('aria-expanded', 'true')
    expect(chatBtn).toHaveAttribute('aria-controls', 'desktop-chat-card')
    fireEvent.click(chatBtn)

    expect(stores.ui.setMode).toHaveBeenCalledExactlyOnceWith('timeline')
  })

  it('marks an open desktop card on the shell root for the layout', () => {
    stores.ui.mode = 'timeline'
    const view = render(renderHome())

    expect(document.querySelector('.app-shell-root')).toHaveAttribute('data-desktop-card-open', 'false')

    // Search and chat share the right edge, so both reserve the same space.
    stores.ui.mode = 'search'
    view.rerender(renderHome())

    expect(document.querySelector('.app-shell-root')).toHaveAttribute('data-desktop-card-open', 'true')

    stores.ui.mode = 'chat'
    view.rerender(renderHome())

    expect(document.querySelector('.app-shell-root')).toHaveAttribute('data-desktop-card-open', 'true')
  })

  it('switches between chat and search from the mobile menu', () => {
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    render(renderHome())

    fireEvent.click(screen.getByRole('button', { name: 'Menu' }))
    const modes = within(screen.getByRole('group', { name: 'Mode' }))
    expect(modes.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(modes.getByRole('button', { name: 'Search' }))
    expect(stores.ui.setMode).toHaveBeenCalledExactlyOnceWith('search')
  })

  it('opens chat from the AI button in timeline mode', () => {
    stores.ui.mode = 'timeline'
    render(renderHome())

    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))

    expect(stores.ui.setMode).toHaveBeenCalledWith('chat')
  })

  it('closes open search card on Escape and returns focus to search launcher', () => {
    stores.ui.mode = 'search'
    render(renderHome())

    const searchLauncher = screen.getByRole('button', { name: 'Hide search' })
    expect(searchLauncher).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(stores.ui.setMode).toHaveBeenCalledWith('timeline')
    expect(document.activeElement).toBe(searchLauncher)
  })

  it('closes open chat card on Escape and returns focus to AI chat launcher', () => {
    stores.ui.mode = 'chat'
    render(renderHome())

    const chatLauncher = screen.getByRole('button', { name: 'Hide chat' })
    expect(chatLauncher).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(stores.ui.setMode).toHaveBeenCalledWith('timeline')
    expect(document.activeElement).toBe(chatLauncher)
  })

  it('leaves Escape to a focused day note and keeps the card open', () => {
    stores.ui.mode = 'search'
    render(renderHome())
    const note = document.createElement('div')
    note.contentEditable = 'true'
    note.tabIndex = 0
    document.body.appendChild(note)
    note.focus()

    fireEvent.keyDown(note, { key: 'Escape' })

    expect(stores.ui.setMode).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(note)
    note.remove()
  })

  it('moves focus to the Chat launcher when the chat shortcut closes a focused composer', () => {
    stores.ui.mode = 'chat'
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')
    render(renderHome())
    const card = document.createElement('aside')
    card.id = 'desktop-chat-card'
    const composer = document.createElement('textarea')
    card.appendChild(composer)
    document.body.appendChild(card)
    composer.focus()

    fireEvent.keyDown(window, { key: 's', metaKey: true, shiftKey: true })

    expect(stores.ui.setMode).toHaveBeenCalledWith('timeline')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Hide chat' }))
    card.remove()
  })

  it('leaves focus in a day note when the chat shortcut closes the card', () => {
    stores.ui.mode = 'chat'
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')
    render(renderHome())
    const note = document.createElement('div')
    note.contentEditable = 'true'
    note.tabIndex = 0
    document.body.appendChild(note)
    note.focus()

    fireEvent.keyDown(window, { key: 's', metaKey: true, shiftKey: true })

    expect(stores.ui.setMode).toHaveBeenCalledWith('timeline')
    expect(document.activeElement).toBe(note)
    note.remove()
  })

  it.each([
    ['k', 'chat', 'chat-input', 'Hide chat'],
    ['f', 'search', 'search-input', 'Hide search'],
  ] as const)(
    'closes the desktop %s-shortcut card when its field already has focus',
    (key, openMode, inputId, launcherName) => {
      stores.ui.mode = openMode
      vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')
      render(renderHome())
      const launcher = screen.getByRole('button', { name: launcherName })
      const field = document.createElement('textarea')
      field.id = inputId
      document.body.appendChild(field)
      field.focus()

      fireEvent.keyDown(window, { key, metaKey: true })

      expect(stores.ui.setMode).toHaveBeenCalledWith('timeline')
      expect(document.activeElement).toBe(document.body)
      expect(launcher).not.toHaveFocus()
      field.remove()
    },
  )

  it('keeps the shortcut as focus-only on narrow viewports', () => {
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')
    render(renderHome())
    const field = document.createElement('textarea')
    field.id = 'chat-input'
    document.body.appendChild(field)
    field.focus()

    fireEvent.keyDown(window, { key: 'k', metaKey: true })

    expect(stores.ui.setMode).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field)
    field.remove()
  })

  it('treats chat mode as an open chat card once a narrow viewport flips to wide', () => {
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    const view = render(renderHome())

    stores.viewport.isNarrow = false
    view.rerender(renderHome())

    // Desktop card visibility is derived from the mode, so there is no stale
    // closed state left over from the narrow layout.
    expect(screen.getByRole('button', { name: 'Hide chat' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('opens search from the timeline with the find shortcut and switches cards with the mode shortcuts', () => {
    stores.ui.mode = 'timeline'
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')
    const view = render(renderHome())

    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    expect(stores.ui.setMode).toHaveBeenLastCalledWith('search')

    // Cmd+K while the search card is open switches to the chat card.
    stores.ui.mode = 'search'
    stores.ui.setMode.mockClear()
    view.rerender(renderHome())

    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(stores.ui.setMode).toHaveBeenLastCalledWith('chat')
  })
})

describe('AppShell workspace chrome', () => {
  const renderHome = () => (
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<AppShell />}>
          <Route index element={<div>Timeline content</div>} />
        </Route>
      </Routes>
    </MemoryRouter>
  )

  beforeEach(() => {
    installMatchMedia(false)
    stores.tabSync = { isPrimary: true, databaseStale: false }
    stores.days = { loaded: true, loading: false, days: [{}] }
    stores.settings.dismissedSetupNotices = { ai: true, sync: true }
    stores.settings.llmSecrets = { gemini: { apiKey: 'test-key' } }
    stores.sync.activeProvider = 'google-drive'
    stores.sync.status.connected = true
    stores.sync.syncAttention = null
    stores.ui.mode = 'timeline'
    stores.ui.chatPanelOpen = false
    stores.ui.chatMessageCount = 0
    stores.ui.timelineEmpty = null
    stores.viewport.isNarrow = false
    stores.ui.setMode.mockClear()
    setWorkspaces([personalWorkspace])
  })

  it('shows plain Rivolo without workspace chrome for one notebook', () => {
    render(renderHome())
    expect(screen.getByRole('link', { name: 'Home' })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Change workspace/ })).not.toBeInTheDocument()
    expect(document.querySelector('.workspace-title')).toBeNull()
    expect(screen.getByRole('banner')).not.toHaveTextContent('×')
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true })
    expect(stores.ui.setMode).toHaveBeenCalledWith('chat')
  })

  it('shows Rivolo × [badge] on Timeline with two workspaces', () => {
    setWorkspaces([personalWorkspace, workWorkspace], { view: workWorkspace.id })
    render(renderHome())
    const header = screen.getByRole('banner')
    expect(header).toHaveTextContent('×')
    expect(header.querySelector('.workspace-title')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Change workspace · Work' })).toBeVisible()
  })

  it('shows the static workspace badge in Settings', () => {
    setWorkspaces([personalWorkspace, workWorkspace])
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route path="settings" element={<div>Settings content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByRole('banner')).toHaveTextContent('×')
    expect(screen.getByRole('img', { name: 'Personal' })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Change workspace/ })).not.toBeInTheDocument()
  })

  it('keeps the mobile header balanced with the workspace trigger and static badge', () => {
    setWorkspaces([personalWorkspace, workWorkspace])
    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    const view = render(renderHome())
    const header = screen.getByRole('banner')
    expect(header).toHaveClass('mobile-shell-gutters')
    expect(screen.getByRole('button', { name: 'Change workspace · Personal' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Home' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Menu' })).toBeVisible()
    view.unmount()

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route path="settings" element={<div>Settings content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    const settingsHeader = screen.getByRole('banner')
    expect(settingsHeader).toHaveClass('mobile-workspace-header', 'mobile-shell-gutters')
    expect(screen.getByRole('img', { name: 'Personal' })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Change workspace/ })).not.toBeInTheDocument()
  })

  it('prefixes sync attention with the active workspace name only when chrome is visible', async () => {
    stores.sync.syncAttention = { operation: 'push', message: 'Google Drive changed remotely.', at: 0 }
    setWorkspaces([personalWorkspace, workWorkspace], { view: workWorkspace.id })
    const view = render(renderHome())
    await userEvent.click(screen.getByRole('button', { name: '1 item needs attention' }))
    expect(screen.getByRole('button', { name: '1 item needs attention' })).toBeVisible()
    expect(screen.getByText('Work: Google Drive changed remotely.')).toBeVisible()
    view.unmount()

    setWorkspaces([personalWorkspace])
    render(renderHome())
    await userEvent.click(await screen.findByRole('button', { name: '1 item needs attention' }))
    expect(screen.getByText('Google Drive changed remotely.')).toBeVisible()
  })

  it('hides the desktop tray on All and keeps a read-only mobile menu', async () => {
    setWorkspaces([personalWorkspace, workWorkspace], { view: 'all' })
    const view = render(renderHome())
    expect(screen.queryByRole('button', { name: 'Chat' })).not.toBeInTheDocument()
    view.unmount()

    stores.viewport.isNarrow = true
    stores.ui.mode = 'chat'
    render(renderHome())
    expect(screen.getByRole('button', { name: 'Menu' })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Menu' }))
    expect(screen.queryByRole('button', { name: 'Clear chat' })).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Mode' })).not.toBeInTheDocument()
  })

  it('does not toggle the chat card with Cmd+Shift+S when workspace switching owns it', () => {
    setWorkspaces([personalWorkspace, workWorkspace])
    stores.ui.mode = 'chat'
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel')
    render(renderHome())
    fireEvent.keyDown(window, { key: 's', metaKey: true, shiftKey: true })
    expect(stores.ui.setMode).not.toHaveBeenCalled()
  })
})
