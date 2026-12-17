export default function Privacy() {
  return (
    <div className="space-y-4">
      <header className="px-3 pt-1">
        <h1 className="text-2xl font-bold tracking-normal text-slate-700">Privacy</h1>
        <p className="mt-1 text-xs text-slate-500">Effective date: December 17, 2026</p>
      </header>

      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm text-sm leading-relaxed text-slate-600">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-400">1) Controller</h2>
        <p className="mt-2">Diego Giorgini ("we", "us")</p>
        <p>
          Contact:{' '}
          <a
            href="mailto:privacy@diegobit.com"
            className="text-sky-700 underline decoration-sky-300 underline-offset-2"
          >
            privacy@diegobit.com
          </a>
        </p>
        <p>Location: Italy</p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">2) What this app does</h2>
        <p className="mt-2">
          Rivolo is a local-first notes app. By default, notes and settings are stored in your browser on your
          device.
        </p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">3) Personal data we process</h2>
        <div className="mt-2 space-y-2">
          <p>
            <span className="font-semibold text-slate-700">A) Local app data (on your device)</span>
            <br />
            Notes content, app settings/preferences, and sync status metadata.
          </p>
          <p>
            <span className="font-semibold text-slate-700">B) Hosting/security data (Cloudflare)</span>
            <br />
            Technical request data such as IP address, user agent/browser info, URL, date/time, and related
            security/performance metadata.
          </p>
          <p>
            <span className="font-semibold text-slate-700">C) Optional AI feature</span>
            <br />
            If you invoke an AI feature, your browser sends your prompt and relevant notes context directly to the
            provider you selected: Google Gemini, Anthropic, OpenAI, or an OpenAI-compatible endpoint you configured.
            If enabled and supported, the selected provider may also process a native web-search request. Rivolo does
            not automatically send the request to a fallback provider. The request includes the locally stored
            credential needed to authenticate with that provider; Anthropic requests also use Anthropic's required
            direct-browser access opt-in header.
          </p>
          <p>
            <span className="font-semibold text-slate-700">D) Optional cloud sync</span>
            <br />
            If you connect Dropbox, Google Drive, or OneDrive, the selected provider processes the notes data you choose
            to sync. For each provider, a Cloudflare Pages Function exchanges and refreshes OAuth credentials using an
            encrypted HttpOnly cookie; note contents are transferred directly between your browser and the selected
            provider and do not pass through those functions. OneDrive notebooks also store your Microsoft account name
            and the edit date with the lines you write. Everyone with access to a shared folder can see them.
          </p>
          <p>
            Where live updates are enabled, your browser also tells a Cloudflare service which day changed, so your other
            open devices can fetch it from the provider. The service checks that you can open the notebook folder using your
            provider access token, which it does not store. It keeps the changed file&rsquo;s ID and latest revision to avoid
            repeats, and never receives note text or author names.
          </p>
          <p>
            <span className="font-semibold text-slate-700">E) Optional Agent access</span>
            <br />
            If you turn on Agent access for a workspace, Rivolo keeps an encrypted copy of that provider&rsquo;s sign-in,
            your account name and email, and the notebook&rsquo;s location in a Cloudflare database. A Cloudflare service
            uses them to read the notebook and add text to it when an agent you connected asks, so note text passes
            through that service. In OneDrive, added lines show &ldquo;Agent&rdquo; with your account name. Turning Agent
            access off deletes the stored sign-in. You can turn it off in Settings at any time.
          </p>
        </div>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">
          4) Cookies and browser storage
        </h2>
        <p className="mt-2">
          Rivolo does not use analytics, advertising, or profiling cookies. It uses one first-party technical cookie
          per provider, only when you explicitly connect Google Drive, Dropbox, or OneDrive:
        </p>
        <div className="mt-2 space-y-2">
          <p>
            <span className="font-semibold text-slate-700">Cloud sync refresh cookies</span>
            <br />
            Names: <code className="break-all text-xs">rivolo_gdrive_refresh</code> (Google Drive),{' '}
            <code className="break-all text-xs">rivolo_dropbox_refresh</code> (Dropbox), and{' '}
            <code className="break-all text-xs">rivolo_onedrive_refresh</code> (OneDrive). Purpose: keep the sync
            connection working by obtaining new short-lived access tokens without repeatedly asking you to sign
            in. Contents: an OAuth refresh credential encrypted by Rivolo before storage. Duration: up to 400 days
            from its latest refresh, or earlier if you disconnect the provider, revoke access, the credential expires,
            or you clear browser data. Scope and protections: first-party, limited to{' '}
            <code className="break-all text-xs">/api/google-drive</code>,{' '}
            <code className="break-all text-xs">/api/dropbox</code>, or{' '}
            <code className="break-all text-xs">/api/onedrive</code> respectively, HttpOnly, Secure on HTTPS, and
            SameSite=Strict. They are not available to browser JavaScript and are not used for tracking or profiling.
          </p>
          <p>
            <span className="font-semibold text-slate-700">Other technical browser storage</span>
            <br />
            IndexedDB stores the local notes database, chat history, settings, optional AI API keys, and sync
            metadata, including per-day sync baselines and the snapshot taken when you upgrade to daily sync. Session storage temporarily holds Dropbox and OneDrive OAuth validation data and the timeline scroll
            position. Local storage holds the optional debug-logging preference and technical tab-coordination
            entries (a random per-tab identifier and a data-revision counter, with no notes content or personal
            data) that let multiple open Rivolo tabs agree which one runs sync. The PWA service
            worker uses browser cache storage for app files needed for offline use. These mechanisms are used only to
            provide requested app features and are not used to track you across websites.
          </p>
        </div>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">
          5) Purposes and legal bases (GDPR Art. 6)
        </h2>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>
            Provide and secure the app (including hosting/CDN via Cloudflare): Art. 6(1)(f) legitimate interests.
          </li>
          <li>Selected AI provider feature (optional): Art. 6(1)(a) consent.</li>
          <li>Dropbox, Google Drive, or OneDrive sync (optional): Art. 6(1)(a) consent.</li>
        </ul>
        <p className="mt-2">You can use Rivolo without configuring an AI provider or cloud sync.</p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">6) Recipients</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>Cloudflare (hosting/CDN/security and Google Drive/Dropbox/OneDrive OAuth credential exchange)</li>
          <li>Google (Gemini API), Anthropic, or OpenAI, only when selected for an AI request</li>
          <li>The operator of an OpenAI-compatible endpoint you choose, only when that endpoint is selected</li>
          <li>Dropbox (sync provider)</li>
          <li>Google Drive (sync provider)</li>
          <li>Microsoft OneDrive (sync provider)</li>
        </ul>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">7) International transfers</h2>
        <p className="mt-2">
          These providers may process data outside the EU/EEA/UK. Where applicable, transfers rely on appropriate
          safeguards under GDPR (for example, adequacy decisions and/or standard contractual clauses as provided by the
          vendor).
        </p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">8) Retention</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>
            Local app data, including AI provider keys and configuration: kept on your device until you remove it or
            clear site/browser storage. AI keys and configuration are not synced through cloud providers or included
            in notes export.
          </li>
          <li>Cloudflare technical/security data: retained per operational/security configuration.</li>
          <li>
            AI provider, custom endpoint, Dropbox, Google Drive, and OneDrive data: subject to the selected operator's retention
            practices and your account settings. Disconnecting Google Drive or Dropbox clears that provider's refresh
            credential cookie and requests revocation from the provider. Disconnecting OneDrive clears its cookie; to
            revoke Rivolo's access as well, remove it from your Microsoft account's app permissions.
          </li>
        </ul>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">9) Your GDPR rights</h2>
        <p className="mt-2">
          You may have rights to access, rectify, erase, restrict, and port your data, and to object to processing
          based on legitimate interests.
        </p>
        <p className="mt-2">
          Where processing is based on consent (optional AI/cloud-sync features), you can withdraw consent at any time
          by no longer using the feature and disconnecting or removing its credentials.
        </p>
        <p className="mt-2">
          To exercise rights, contact:{' '}
          <a
            href="mailto:privacy@diegobit.com"
            className="text-sky-700 underline decoration-sky-300 underline-offset-2"
          >
            privacy@diegobit.com
          </a>
          .
        </p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">10) Right to complain</h2>
        <p className="mt-2">You can lodge a complaint with your local data protection supervisory authority.</p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">
          11) Automated decision-making
        </h2>
        <p className="mt-2">We do not use automated decision-making that produces legal or similarly significant effects.</p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">12) Changes</h2>
        <p className="mt-2">We may update this notice from time to time and will update the effective date above.</p>

        <h2 className="mt-5 text-xs font-semibold uppercase tracking-wide text-slate-400">Third-party privacy links</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>
            <a
              href="https://www.cloudflare.com/privacy/"
              target="_blank"
              rel="noreferrer"
              className="text-sky-700 underline decoration-sky-300 underline-offset-2"
            >
              Cloudflare Privacy Policy
            </a>
          </li>
          <li>
            <a
              href="https://policies.google.com/privacy"
              target="_blank"
              rel="noreferrer"
              className="text-sky-700 underline decoration-sky-300 underline-offset-2"
            >
              Google Privacy Policy
            </a>
          </li>
          <li>
            <a
              href="https://www.anthropic.com/legal/privacy"
              target="_blank"
              rel="noreferrer"
              className="text-sky-700 underline decoration-sky-300 underline-offset-2"
            >
              Anthropic Privacy Policy
            </a>
          </li>
          <li>
            <a
              href="https://openai.com/policies/privacy-policy/"
              target="_blank"
              rel="noreferrer"
              className="text-sky-700 underline decoration-sky-300 underline-offset-2"
            >
              OpenAI Privacy Policy
            </a>
          </li>
          <li>
            <a
              href="https://www.dropbox.com/privacy"
              target="_blank"
              rel="noreferrer"
              className="text-sky-700 underline decoration-sky-300 underline-offset-2"
            >
              Dropbox Privacy Policy
            </a>
          </li>
          <li>
            <a
              href="https://www.microsoft.com/privacy/privacystatement"
              target="_blank"
              rel="noreferrer"
              className="text-sky-700 underline decoration-sky-300 underline-offset-2"
            >
              Microsoft Privacy Statement
            </a>
          </li>
        </ul>
        <p className="mt-2">
          If you configure a custom endpoint, its operator's privacy, retention, security, and international-transfer
          terms apply. Rivolo cannot determine or control those practices.
        </p>
      </section>
    </div>
  )
}
