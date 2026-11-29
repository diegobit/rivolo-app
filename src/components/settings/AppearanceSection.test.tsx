import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import AppearanceSection from './AppearanceSection'

type Overrides = Partial<React.ComponentProps<typeof AppearanceSection>>

const renderSection = (overrides: Overrides = {}) => {
  const props: React.ComponentProps<typeof AppearanceSection> = {
    themePreference: 'system',
    appIdentity: 'rivolo',
    onAppIdentityChange: vi.fn(),
    wallpaper: 'thoughts-light',
    highlightInputMode: false,
    autocorrection: true,
    animations: true,
    fontPreset: 'monospace',
    titleFont: 'handlee',
    bodyFontChoice: 'iawriter',
    onThemePreferenceChange: vi.fn(),
    onWallpaperChange: vi.fn(),
    onHighlightInputModeChange: vi.fn(),
    onAutocorrectionChange: vi.fn(),
    onAnimationsChange: vi.fn(),
    onFontPresetChange: vi.fn(),
    onTitleFontChange: vi.fn(),
    onBodyFontChoiceChange: vi.fn(),
    ...overrides,
  }

  render(<AppearanceSection {...props} />)
  return props
}

describe('AppearanceSection', () => {
  it.each([false, true])('offers the app icon choice with advanced=%s', async (advanced) => {
    const onAppIdentityChange = vi.fn()
    renderSection({ advanced, appIdentity: 'ait', onAppIdentityChange })
    const icons = screen.getByRole('radiogroup', { name: 'App icon' })
    const ait = within(icons).getByRole('radio', { name: 'Rivolo x AIT' })
    expect(ait).toHaveAttribute('aria-checked', 'true')
    expect(ait.querySelector('img')).toHaveAttribute('src', '/icons/ait-180.png')
    await userEvent.click(within(icons).getByRole('radio', { name: 'Rivolo' }))
    expect(onAppIdentityChange).toHaveBeenCalledExactlyOnceWith('rivolo')
  })

  it('shows the selected theme and emits theme changes', async () => {
    const onThemePreferenceChange = vi.fn()
    renderSection({ themePreference: 'dark', onThemePreferenceChange })

    expect(screen.getByRole('button', { name: 'System' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Light' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Dark' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('group', { name: 'Theme' })).toContainElement(
      screen.getByRole('button', { name: 'System' }),
    )

    await userEvent.click(screen.getByRole('button', { name: 'System' }))
    expect(onThemePreferenceChange).toHaveBeenCalledExactlyOnceWith('system')
  })

  it('shows font presets and autocorrection in the basic section', async () => {
    const onFontPresetChange = vi.fn()
    renderSection({ fontPreset: 'proportional', onFontPresetChange })

    expect(screen.getByRole('button', { name: 'Monospace' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Proportional' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('switch', { name: 'Autocorrection' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'No background' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Highlight input mode (mobile only)' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Animations' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Bree Serif' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Inconsolata' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Monospace' }))
    expect(onFontPresetChange).toHaveBeenCalledExactlyOnceWith('monospace')
  })

  it('adds background and editor controls alongside the basic controls in advanced mode', async () => {
    const onWallpaperChange = vi.fn()
    renderSection({ advanced: true, wallpaper: 'none', onWallpaperChange })

    // Basic controls remain, except the font preset row which the
    // title/body font pickers replace in advanced mode.
    expect(screen.queryByRole('button', { name: 'Monospace' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'System' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Autocorrection' })).toBeInTheDocument()
    // Advanced controls are added.
    expect(screen.getByRole('button', { name: 'No background' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('switch', { name: 'Highlight input mode (mobile only)' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Rivolo Light' }))
    expect(onWallpaperChange).toHaveBeenCalledExactlyOnceWith('thoughts-light')
  })

  it('turns animations off from the advanced section', async () => {
    const onAnimationsChange = vi.fn()
    renderSection({ advanced: true, onAnimationsChange })

    const toggle = screen.getByRole('switch', { name: 'Animations' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(toggle)
    expect(onAnimationsChange).toHaveBeenCalledExactlyOnceWith(false)
  })

})
