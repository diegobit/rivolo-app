import { useId, useMemo } from 'react'
import CodeMirror from '@uiw/react-codemirror'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorView } from '@codemirror/view'
import { editorHighlights } from '../../lib/editorHighlights'
import {
  type BodyFontChoice,
  type FontPreset,
  type TitleFont,
  bodyFontChoiceFamilies,
  bodyFontChoiceOptions,
  fontPresetOptions,
  getMonospaceFontLetterSpacing,
  getMonospaceFontSize,
  titleFontFamilies,
} from '../../lib/fonts'
import SegmentedControl from '../SegmentedControl'
import SettingRow from './SettingRow'
import { themePreferenceLabels, type ThemePreference } from '../../lib/theme'
import SettingsToggle from './SettingsToggle'

type AppearanceSectionProps = {
  themePreference: ThemePreference
  wallpaper: 'none' | 'thoughts-light' | 'thoughts-high'
  autocorrection: boolean
  // Omitted when no notebook records line authors.
  lineAuthors?: boolean
  animations: boolean
  fontPreset: FontPreset | 'custom'
  titleFont: TitleFont
  bodyFontChoice: BodyFontChoice
  advanced?: boolean
  onThemePreferenceChange: (value: ThemePreference) => void
  onWallpaperChange: (value: 'none' | 'thoughts-light' | 'thoughts-high') => void
  onAutocorrectionChange: (enabled: boolean) => void
  onLineAuthorsChange?: (enabled: boolean) => void
  onAnimationsChange: (enabled: boolean) => void
  onFontPresetChange: (preset: FontPreset) => void
  onTitleFontChange: (titleFont: TitleFont) => void
  onBodyFontChoiceChange: (choice: BodyFontChoice) => void
}

// Same height and rounding as the segmented controls beside it.
const selectClass =
  'min-h-11 w-full appearance-none rounded-full border border-slate-300 bg-white pl-4 pr-10 text-sm font-medium text-slate-700 outline-none [@media(pointer:coarse)]:text-base transition focus-visible:ring-2 focus-visible:ring-[var(--theme-accent-text)]'

export default function AppearanceSection({
  themePreference,
  wallpaper,
  autocorrection,
  lineAuthors,
  animations,
  fontPreset,
  bodyFontChoice,
  advanced = false,
  onThemePreferenceChange,
  onWallpaperChange,
  onAutocorrectionChange,
  onLineAuthorsChange,
  onAnimationsChange,
  onFontPresetChange,
  onBodyFontChoiceChange,
}: AppearanceSectionProps) {
  const headingId = useId()
  const previewExtensions = useMemo(() => [
    markdown({ base: markdownLanguage }),
    EditorView.lineWrapping,
    ...editorHighlights,
    EditorView.theme({
      '&.cm-editor, & .cm-scroller': { backgroundColor: 'transparent' },
      '.cm-scroller': {
        fontFamily: bodyFontChoiceFamilies[bodyFontChoice],
        fontSize: bodyFontChoice === 'lato' ? '1rem' : getMonospaceFontSize(bodyFontChoice),
        letterSpacing: bodyFontChoice === 'lato' ? 'normal' : getMonospaceFontLetterSpacing(bodyFontChoice),
        fontWeight: '400',
        fontFeatureSettings: "'liga' 0, 'calt' 0",
        fontSynthesis: 'weight style',
        color: 'var(--theme-editor-text)',
      },
      '.cm-content': { padding: '0' },
      '.cm-line': { paddingLeft: '0', paddingRight: '0' },
    }),
  ], [bodyFontChoice])

  const renderFontPreviewContent = () => (
    <>
      <p className="text-xl" style={{ fontFamily: titleFontFamilies.handlee }}>
        <span className="font-bold text-slate-700">Today</span>
        <span className="ml-2 font-normal text-slate-400">July 16</span>
      </p>
      <div className="mt-1">
        <CodeMirror
          value={"- [ ] @bob send message for breakfast at 8:30\nBudget: 1,024 € + 15% ≈ 1,178 € --> due 31/12 (v1.0)\nA little *something italic*\n# A bold header"}
          extensions={previewExtensions}
          basicSetup={false}
          editable={false}
          readOnly
        />
      </div>
    </>
  )

  const wallpaperPreviewOpacity =
    wallpaper === 'none'
      ? 'opacity-0'
      : wallpaper === 'thoughts-light'
        ? 'opacity-[var(--theme-wallpaper-light-opacity)]'
        : 'opacity-[var(--theme-wallpaper-strong-opacity)]'

  const wallpaperPreviewLabel =
    wallpaper === 'none'
      ? 'No background preview'
      : wallpaper === 'thoughts-light'
        ? 'Rivolo Light background preview'
        : 'Rivolo Strong background preview'

  // One sample shows both choices: the body font on a day card, sitting on
  // the chosen background, so phones no longer need a second, taller sample.
  const preview = (
    <div className="relative mb-2 mt-1 overflow-hidden rounded-xl border border-slate-200 bg-[var(--theme-page)] p-2.5 sm:p-4">
      {advanced && (
        <div
          role="img"
          aria-label={wallpaperPreviewLabel}
          className={`absolute inset-0 bg-[url('/bg-thoughts.jpg')] bg-fixed bg-cover bg-center transition-[filter,opacity] duration-[600ms] motion-reduce:transition-none ${wallpaperPreviewOpacity}`}
          style={{ filter: 'var(--theme-wallpaper-filter)' }}
        />
      )}
      <div className="relative rounded-[4px] border border-slate-200/60 bg-[var(--theme-surface)] px-3 py-2 [box-shadow:var(--theme-card-shadow-soft)]">
        {renderFontPreviewContent()}
      </div>
    </div>
  )

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      {/* The tab already names the page; the heading stays for assistive tech. */}
      <h2 id={headingId} className="sr-only">Appearance</h2>

      <div className="settings-card">
        <h3 className="settings-title">Display</h3>
        <div className="mt-1 divide-y divide-slate-200">
          <SettingRow label="Theme">
            <SegmentedControl
              label="Theme"
              className="[&_button]:min-h-11"
              options={(['system', 'light', 'dark'] as const).map((option) => ({
                value: option,
                label: themePreferenceLabels[option],
              }))}
              value={themePreference}
              onChange={onThemePreferenceChange}
            />
          </SettingRow>

          {!advanced && (
            <div>
              <SettingRow label="Font">
                <SegmentedControl
                  label="Font preset"
                  className="[&_button]:min-h-11"
                  options={fontPresetOptions.map((option) => ({
                    value: option.id,
                    label: option.label,
                  }))}
                  value={fontPreset}
                  onChange={onFontPresetChange}
                />
              </SettingRow>
              {fontPreset === 'custom' && (
                <p className="-mt-1 mb-3 text-xs text-slate-500">Custom font settings are active.</p>
              )}
              {preview}
            </div>
          )}

          {advanced && (
            <>
              {/* Font names are too long for a segmented control on phones, so
                  this uses a native select (the system picker on iOS). */}
              <SettingRow label="Body font" htmlFor="appearance-body-font">
                <span className="relative sm:min-w-[10.5rem]">
                  <select
                    id="appearance-body-font"
                    className={selectClass}
                    value={bodyFontChoice}
                    onChange={(event) => onBodyFontChoiceChange(event.target.value as BodyFontChoice)}
                  >
                    {bodyFontChoiceOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <svg className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path fillRule="evenodd" d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.58l3.3-3.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.42Z" clipRule="evenodd" />
                  </svg>
                </span>
              </SettingRow>
              <SettingRow label="Background">
                <SegmentedControl
                  label="Background"
                  className="[&_button]:min-h-11"
                  options={[
                    { value: 'none', label: 'None', ariaLabel: 'No background' },
                    { value: 'thoughts-light', label: 'Light', ariaLabel: 'Rivolo Light' },
                    { value: 'thoughts-high', label: 'Strong', ariaLabel: 'Rivolo Strong' },
                  ] as const}
                  value={wallpaper}
                  onChange={onWallpaperChange}
                />
              </SettingRow>
              <div className="pt-3">{preview}</div>
            </>
          )}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-title">Behavior</h3>
        <div className="-mx-3 mt-1">
          <SettingsToggle
            checked={autocorrection}
            label="Autocorrection"
            onChange={onAutocorrectionChange}
          />
          {lineAuthors !== undefined && onLineAuthorsChange && (
            <SettingsToggle checked={lineAuthors} label="Line authors in OneDrive notebooks" onChange={onLineAuthorsChange} />
          )}
          {advanced && <SettingsToggle checked={animations} label="Animations" onChange={onAnimationsChange} />}
        </div>
      </div>
    </section>
  )
}
