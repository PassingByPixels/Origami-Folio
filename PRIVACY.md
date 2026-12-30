# Privacy Policy — Origami Folio

**Effective date: 30 December 2026**

Origami Folio ("the extension") is a Chrome extension by Origami Labs for
creating, editing, presenting and exporting `.origami.html` documents. This
policy explains, plainly, what the extension does and does not do with your data.

## The short version

**Origami Folio collects nothing.** It has no accounts, no sign-in, no
analytics, no telemetry, and no tracking. It makes no network requests to send
your data anywhere. Your documents and settings stay on your own device. We — the
developers — never see them.

## What stays on your device

Everything. Specifically:

- **Your documents.** The `.origami.html` files you open, create and edit are
  read from and written back to your own device, only when you explicitly open
  or save them.
- **Preferences and recents.** Settings such as your theme, and the list of
  recently opened documents, are stored locally using the browser's `storage`
  API so the app can restore them next time.
- **Autosave and backups.** While you edit, the Studio keeps local autosave
  snapshots and timestamped backups of the current document (in IndexedDB and
  the browser's private file storage) so your work isn't lost. These never leave
  your device. (This is why the extension requests `unlimitedStorage` — documents
  can be several megabytes, and the default quota is too small for reliable local
  backups.)

None of this data is transmitted to us or to any third party.

## Permissions, in plain terms

- **`storage` / `unlimitedStorage`** — store your preferences, recents, autosaves
  and backups locally, as described above.
- **`file:///*` (and the file:// content script)** — let the extension recognise
  an `.origami.html` file you double-click or choose, open it in the Studio, and
  save your edits back to that same file. It only touches files you explicitly
  open, and it does not browse, collect or transmit your files. (You also have to
  enable "Allow access to file URLs" for the extension.)
- **`nativeMessaging`** — connects to **Origami Live**, a small helper that you
  install separately. It serves the document that you edit from your own machine
  over your own local network (Go Live), and it lets an AI program on the same
  computer build and edit your documents. The extension asks the helper if it is
  there when you open the Studio, to show its status; "Turn off for this browser"
  stops that. It connects only to that local helper; nothing is sent to us or to
  any remote server.
- **`alarms`** — makes the connection to that helper again after the browser
  stopped the extension in the background.

## Network activity

The extension makes **no network requests** for its own operation, and contains
**no analytics or telemetry**. There are three cases where *your content* can
cause network activity — all under your control:

- **Pages and pictures from the internet that are in your document.** A picture
  with a web address, or a Stage (a page with its own code, made by you or by
  your own AI program), can load content from the address that is written in it.
  Your browser asks that address directly, subject to *its* privacy policy — not
  ours. A document from another person is locked: nothing loads until you press
  Unlock.
- **Live embeds via Go Live.** If you add an embed (for example a video or a
  dashboard) to a document and then use Go Live, your browser will load that
  embedded content directly from the third party that hosts it. That request goes
  to that third party, subject to *their* privacy policy — not to us. Offline,
  embeds are shown as static link cards and load nothing.
- **Serving on your local network.** When you choose Go Live, the document is
  served from your machine to other devices *you* point at it on your own local
  network. It is not uploaded to the internet or to us.

## Export

Exporting to PowerPoint, Word or image formats happens entirely on your device.
No document content is sent anywhere to perform an export.

## Remote code

All of the extension's own code ships inside the package; the extension never
downloads its own code from a remote server. One kind of page in a document, a
**Stage**, is a web page with its own code, written by you or by your own AI
program. It can name a library at an address on the internet. It runs in a
sandboxed frame that has no access to the extension, to your other files or to
the browser's storage. In a document from another person, no such code runs
until you press Unlock.

## Data sharing and sale

We do **not** sell or transfer your data to third parties. We do **not** use or
transfer your data for any purpose unrelated to the extension's single purpose,
and we do **not** use it to determine creditworthiness or for lending. There is
no user data for us to share, because we never collect any.

## Children

The extension is a general-purpose document tool and is not directed at children.
It collects no personal information from anyone.

## Changes to this policy

If this policy changes, the updated version will be published at this same
location with a new effective date.

## Contact

Origami Labs — via the project repository at
<https://github.com/PassingByPixels/Origami-Folio>.
