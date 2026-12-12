# Page Copy 1.2.4

- Include offscreen sections that Chrome defers rendering in PNGs and image tiles, even when the page replaces a section during capture.
- Load content on pages that scroll left or upwards and restore the original scroll position.
- Wait for delayed images inside open shadow roots and for CSS backgrounds in screenshots, PDF and MHTML. Page Copy uses the page's existing requests.
- Exclude hidden documents from rendered text exports and update bundled dependencies.

For AI, use Markdown or TXT for text and the PNG tiles for small visual details. A receiving chat can still resize images. SVG export extracts inline vectors; it does not turn an arbitrary page into vectors. Offline snapshots do not reproduce servers, logins, or content that was never loaded. See the [researched format guide](https://github.com/Majkey25/page-copy-extension/blob/main/docs/export-formats.md) for comparisons and limits.

Download `page-copy-extension.zip`, extract it to a permanent folder, and load it through Developer mode in Chrome or Edge. To update, replace the installed files and click **Reload** on the extension card. This is an unpacked extension, not a Chrome Web Store listing.
