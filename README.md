<h1 align="center">WhatsApp members extractor</h1>

A vibe coded WhatsApp browser client that extracts all members from your groups
and downloads them as a CSV file. Everything runs in your browser, nothing is
stored and the client is un-linked from your account. To avoid any issues with
the linked clients, don't close the browser tab before you log out or the
extraction process is finished. For best results, try to keep WhatsApp open on
your phone while the extraction takes place.

## Usage

1. Open the [app](https://ilinaraducristian.github.io/wa-members-extractor)
   and press the "Request pairing" button.
3. On your phone, open WhatsApp, then **Settings**, **Linked devices**,
   **Link a device**, and scan the code.
4. The client starts the background sync and loads your groups and members.
5. After it's done, it downloads a CSV file with the members.

## Building

Run `bun install` and `bun build` to create a static index.html file in the
"dist" directory.

## Acknowledgements

WhatsApp members extractor uses:
- [whatsapp-rust-bridge](https://github.com/oxidezap/whatsapp-rust-bridge)
- [qr](https://github.com/forgesworn/qr)

WhatsApp members extractor is an unofficial client and is not affiliated with
WhatsApp or Meta. Using an unofficial client may be against WhatsApp's terms of
service and could get an account suspended. Use it at your own risk. WhatsApp
is a trademark of WhatsApp LLC.

Licensed under the [MIT License](LICENSE).
