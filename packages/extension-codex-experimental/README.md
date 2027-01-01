# Loom.js Companion

This Manifest V3 extension authenticates a user-initiated Loom session. External messages can query
status or log out. A separate provider-specific message lets the exact authorized experimental
workbench request a short-lived access token and account-routing ID for direct non-auth provider
requests; refresh and ID tokens remain extension-only. A page must match the manifest and receive a
one-time exact-origin approval from trusted extension UI before any auth message is accepted. Model
requests are direct-first. A pre-response browser failure retries the credential-free request body
through the same origin-authorized extension, which then handles the prompt and response stream.
Rejected provider responses are reduced to a bounded code, sanitized 512-character message,
retryability classification, and a capped millisecond delay parsed from `Retry-After`; complete
bodies and response headers never cross the extension port.

After forwarding the complete response, the extension sends a request-scoped `end` and waits for a
strictly matching Companion `end-ack` before disconnecting the Port. A one-second fallback closes
the Port for compatibility with older Companion versions. Disconnect before `end` still cancels the
provider request; the fallback runs only after the response has already been delivered as complete.

The unpacked extension is version `0.9.0`. Reload it in `chrome://extensions` and check the version
at the top of Options. Choose the model and reasoning effort on the approved website.

It remains an unsupported ChatGPT/Codex compatibility experiment. Chrome Web Store packaging does
not make the provider integration supported or authorized. Do not submit it publicly until the
provider/client-registration blocker in `docs/chrome-web-store-submission.md` is resolved.

## Current development ID

The unpacked extension ID observed for this repository checkout on 20 July 2026 is:

```text
foofdcgdelahbdgdfgocoeajdodhjbjo
```

This value is prefilled in `packages/example-codex-experimental/deployment-config.js`. It is
development metadata, not a credential, and is separate from the assigned Chrome Web Store ID
`gdcebopdllcifgleoefgbobdopiaholg`.

Chrome can assign a different unpacked ID if the path, package, profile, or key changes. Always copy
the authoritative current value from `chrome://extensions`. The workbench field is editable and
remembers a valid ID locally.

## Build and install unpacked

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @mgravey/loom-extension-codex-experimental build
```

Then:

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Select **Load unpacked**.
4. Choose `packages/extension-codex-experimental/dist`.
5. Copy the extension ID shown by Chrome.
6. Open **Details → Extension options**.
7. Read the data disclosure, explicitly enable the bridge, and authenticate.

The manifest routes external messages from HTTPS websites to the service worker so a site can ask to
appear in **Waiting for approval**. That routing is not authorization: credential, status, logout,
and model-relay operations remain blocked until the user approves the sender's exact origin in
trusted extension UI. For local development, only `localhost:4173` and `127.0.0.1:4173` pass the
service-worker check. After rebuilding, select **Reload** on the extension card so Chrome applies
manifest changes.

Authorization uses trusted session storage by default and is lost when Chrome closes. On a private
computer, select **Remember sign-in on this Chrome profile** and confirm the warning to migrate the
refresh credential and account-routing ID to trusted local extension storage. The setting is tied to
the current Chrome profile, not a Loom website login or operating-system unlock. Turning it off
moves a current sign-in back to session storage; logout and disabling the bridge clear both areas.
Access tokens remain memory-only, ID tokens are not retained, and login transaction state always
remains session-only.

The build copies only local extension HTML, JavaScript, manifest, privacy disclosure, and icon
assets. The extension package contains no remotely hosted scripts, `eval`, or dynamic code loader.
Authentication HTTPS requests carry data; they do not supply executable extension logic.

The manifest icons use a compact square crop of the standalone Direction 08 Loom mark. Shortening
the long input tails lets the weave and endpoint rings occupy almost the full height of Chrome's
16px UI while preserving their proportions. The same colored artwork is declared as an enabled
toolbar action on every site. This is presentation only: it adds no page permission, content script,
or active-tab access. The options and bundled privacy-page headings play the full self-contained
Lottie weave once, then hold on its final frame. Reduced-motion preferences and rendering failures
retain the compact 128px PNG fallback.

## Codex model discovery

After rebuilding the unpacked extension, select **Reload** in `chrome://extensions` and refresh the
approved website. An approved site can list the models visible to the signed-in account with a
single external message. Use the ID of the installed Companion as `extensionId`.

```js
const requestId = crypto.randomUUID();
const result = await chrome.runtime.sendMessage(extensionId, {
  protocol: 'loom/codex-models-experimental',
  version: 1,
  type: 'listModels',
  requestId,
});
```

Check the protocol, version, `type: 'modelsResult'`, and matching `requestId` before using the
reply. A successful reply has `ok: true` and a `models` array of `{ id, label }` entries. Each entry
also contains a bounded `reasoningEfforts` list and may include a `defaultReasoningEffort`. The
extension accepts known effort values for both generation and context compaction. Show only the
levels returned for the selected model. Older builds accept only `medium`. An empty model array
means there are no visible entries. A failed reply has `ok: false` and an `error.code` of
`UNAUTHORIZED_REQUEST`, `AUTHENTICATION_REQUIRED`, `INVALID_REQUEST`, or `UNAVAILABLE`. Older
Companion builds may return an unrelated protocol or no reply.

If version 0.2.2 connects but the model menu is empty, reload a 0.2.3 or later build and choose
**Refresh models** on the website. A session-only sign-in can need renewal after a reload. Model
discovery uses the Codex catalogue format for `0.180.0`. Keep this compatibility version separate
from the Companion version shown in Options and sent in the Loom request header.

Companion checks the manifest, exact site approval, and active account. It fetches the Codex
catalogue at a fixed URL with a 15-second deadline and an 8 MiB response limit. Only entries with
`visibility: 'list'` qualify. The first 256 distinct valid slugs retain provider order. A missing or
invalid display name falls back to the slug. This message never returns credentials, account IDs,
provider instructions, or raw errors. The extension neither stores nor logs the catalogue.

## Connect the local workbench

```sh
pnpm build
python3 -m http.server 4173 --directory packages
```

Open:

```text
http://localhost:4173/example-codex-experimental/workbench.html
```

Enter the extension ID. The page checks it automatically; select **Reconnect** only when needed. The
extension opens its options page on first contact; approve the displayed exact origin, return to the
workbench, and reload. The approval is remembered in trusted local extension storage until revoked
or the bridge is disabled.

If the page logs `origin.access.request` but the extension logs no `message.received` event and no
origin appears under **Waiting for approval**, Chrome rejected the message before the service worker
received it. Rebuild the extension, reload it at `chrome://extensions`, confirm that
`dist/manifest.json` includes `https://*/*` under `externally_connectable.matches`, and retry using
the ID displayed on that same extension card.

The development ID is supplied in three descending-priority ways:

1. `?extensionId=<32-character-id>` query parameter;
2. the last valid ID stored by the site; or
3. `chromeExtensionId` in `deployment-config.js`.

No authentication credential is placed in any of those locations. On the production site only, the
configured Store ID replaces the known legacy unpacked ID retained by an earlier visit; deliberate
query-string and other manually stored IDs remain valid overrides.

## Production Store ID

The Chrome Web Store assigned `gdcebopdllcifgleoefgbobdopiaholg`. Production Pages artifacts use it
by default, and the workbench checks that extension automatically on load.

1. Override `LOOM_CHROME_EXTENSION_ID` only when building for another Store item.
2. Set `chromeWebStoreUrl` to
   `https://chromewebstore.google.com/detail/<listing-slug>/<extension-id>` after the listing URL is
   available.
3. Replace every legal/contact placeholder in `deployment-config.js`.
4. Deploy the website to its final HTTPS origin.
5. Build a production Store package for that exact origin.
6. Retest the Store-installed build before submitting or publishing.

Google recommends making application code insensitive to an extension manifest `key`. Loom follows
that model: internal extension pages use `chrome.runtime.getURL()`, while the separate website keeps
the install-specific extension ID in deployment configuration.

## Create the production Store release files

After <https://mgravey.com/loom.js/> is deployed, build the exact submission ZIP, checksum,
metadata, and mandatory listing media with:

```sh
pnpm chrome:store:release
```

The command defaults to the `https://mgravey.com` origin, `/loom.js` base path,
`https://mgravey.com/loom.js/privacy.html`, `https://mgravey.com/loom.js/support.html`, and
`sideproject@mgravey.com`. `LOOM_CHROME_EXTENSION_ID` may be omitted for the first draft upload. The
extension ID is recorded in submission metadata only because Chrome assigns and owns it; the
companion website's generated deployment configuration now defaults to the assigned Store ID.
Environment variables can override the defaults for another deployment. The release commands:

- require a real public HTTPS origin rather than localhost or reserved example domains;
- retain broad HTTPS message routing while enforcing the separately approved exact origin in the
  service worker;
- verify Manifest V3, description length, every declared icon dimension, and public contact links;
- excludes declarations, maps, build metadata, and library-only entrypoints;
- includes the required `lottie-web` MIT copyright and license notice;
- checks the runtime bundle for common dynamic-code primitives;
- writes a deterministic `store-artifacts/loom-js-companion-<version>.zip` with a root
  `manifest.json`, exact allowlisted inventory, SHA-256 file, and non-secret submission metadata;
  and
- renders the required 440×280 promotional image and a 1280×800 screenshot of the actual packaged
  options page under `store-listing/`.

Store media is uploaded separately and is intentionally excluded from the extension ZIP. Review the
ZIP inventory, checksum, promotional image, and screenshot before every dashboard upload.

## Permissions and hosts

| Declaration                                               | Why it exists                                                                                                                                                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage`                                                 | Keep refresh/routing state in trusted session storage by default; persist it locally only after explicit private-computer confirmation. Store approved exact origins locally and pending login/origin requests only for the session. |
| `declarativeNetRequest`                                   | Install one exact, temporary, tab-scoped redirect from the registered localhost OAuth callback to the extension callback page.                                                                                                       |
| `http://localhost:1455/*`                                 | Match only the provider's registered loopback callback target. No localhost server is contacted.                                                                                                                                     |
| `https://auth.openai.com/*`                               | User-initiated authorization, device-code exchange, and token refresh.                                                                                                                                                               |
| `https://chatgpt.com/backend-api/codex/*`                 | Fetch visible Codex models for an approved site and relay a model request when the page receives no HTTP response.                                                                                                                   |
| `externally_connectable`                                  | Let HTTPS websites request connection approval. The service worker separately requires the user-approved exact origin before auth or model operations; only the fixed local development origins are routed over HTTP.                |
| `chatgpt-callback.html` (web accessible)                  | Target of the tab-scoped rewrite of `http://127.0.0.1:1456/auth/callback` for the website ChatGPT sign-in helper.                                                                                                                    |
| optional `https://api.openai.com/*`, `http://127.0.0.1/*` | Requested only when the user enables the website ChatGPT sign-in helper: relay `/v1/models` and `/v1/responses`, and redirect the loopback callback in the helper's own tab.                                                         |

The extension does not request `history`, `cookies`, `scripting`, `activeTab`, broad website access,
or background analytics.

## Website ChatGPT sign-in helper

Off by default (**Options → Website ChatGPT sign-in helper**). When on, an approved website can run
its own Sign in with ChatGPT from any origin: Companion opens the sign-in window, rewrites only that
tab's navigation to `http://127.0.0.1:1456/auth/callback` into `chatgpt-callback.html`, hands the
callback to the initiating page port, and relays four fixed OpenAI requests with backpressure.
Tokens stay in the website. Details, message contract and manual test steps:
[docs/chatgpt-extension-helper.md](../../docs/chatgpt-extension-helper.md).

## Publication documents

- `docs/chrome-web-store-submission.md` — submission dossier, draft listing, reviewer instructions,
  permission justifications, data disclosure, assets, blockers, and release checklist.
- `packages/example-codex-experimental/privacy.html` — public privacy-policy template.
- `packages/example-codex-experimental/terms.html` — public terms template.
- `packages/example-codex-experimental/legal.html` — publisher/imprint template.
- `packages/example-codex-experimental/support.html` — support and data-deletion instructions.
- `privacy.html` — disclosure bundled inside the extension.

The public templates use `sideproject@mgravey.com` for support and security. Publisher identity and
postal-address placeholders remain visible until the actual publisher and counsel approve them.

## Official Chrome references

- [Prepare an extension](https://developer.chrome.com/docs/webstore/prepare)
- [Privacy fields](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)
- [Program policies](https://developer.chrome.com/docs/webstore/program-policies/policies)
- [Supplying images](https://developer.chrome.com/docs/webstore/images)
- [Publishing workflow](https://developer.chrome.com/docs/webstore/publish)

Companion 0.3.0 uses the Codex Responses streaming compaction trigger. Upgrade the model and
Companion website packages together with the extension; see
[compaction recovery and Studio integration](../../docs/context-compaction.md).

## Custom Responses connections

Companion 0.4.0+ supports custom domains and localhost `/v1/responses` servers. Configure the
endpoint and optional key in extension options, then grant the optional host permission. Approve a
website once under Website access to allow every server. Websites use
`createExtensionResponsesTransport` with a saved connection ID and
`createOpenAICompatibleResponsesModel`; keys and endpoint overrides are not accepted from the page.
ChatGPT sign-in is independent. See [setup and Studio migration](../../docs/local-models.md).

Companion 0.5.0 adds `listExtensionResponsesModels({ runtime, extensionId, sessionId })` to merge
all approved server catalogues. Entries contain stable server-qualified IDs plus their raw model and
connection ID. One Companion-wide website approval covers all servers. Use those fields when
constructing the model/transport; keys never leave Companion. Discovery uses only each saved
endpoint’s sibling `/v1/models`, bounded to eight seconds and 256 KiB per server. Offline servers
are reported separately from successful results.

## Native providers

Companion 0.6.0 adds Anthropic Claude and Google Gemini to the per-server Provider selector. Native
text/function-tool requests use the saved key and native API contract inside the extension. See
[setup and limits](../../docs/local-models.md#anthropic-and-google-gemini).

## Google account experiment

The Google account selector is enabled only in an OAuth-configured experimental build. See
[configuration and evidence](../../docs/subscription-login-experiment.md). Standard manifests
request no additional OAuth permission.
