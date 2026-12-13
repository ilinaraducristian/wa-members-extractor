# member-extractor

A one-shot terminal tool built on the local [`whatsapp-rust`](../whatsapp-rust)
checkout. It pairs by QR code, reads every group the account participates in,
and writes one CSV file next to the executable. Then it exits.

## Run

```bash
cd member-extractor
cargo build --release
./target/release/member-extractor
```

The binary prints a QR code in the terminal. Scan it with WhatsApp on your
phone under **Settings → Linked Devices → Link a Device**. After pairing it
waits for the initial sync, fetches group memberships, writes
`group_members.csv` next to the binary (i.e. `target/release/group_members.csv`
for the command above), and closes.

Set `RUST_LOG=info` (or `debug`) for library diagnostics.

## Rate limiting

Group metadata is fetched slowly on purpose: a 3-second pause between groups,
and a 60-second wait plus retry (up to 5 times) whenever WhatsApp answers
`429 rate-overlimit`. Override with:

- `MEMBER_EXTRACTOR_GROUP_DELAY_SECS` (default `3`)
- `MEMBER_EXTRACTOR_RATE_LIMIT_WAIT_SECS` (default `60`; the server's own
  `backoff` value wins if it asks for longer)
- `MEMBER_EXTRACTOR_RATE_LIMIT_RETRIES` (default `5`)

A group that stays rate limited after all retries is skipped with a warning;
the CSV still contains the groups that did succeed.

## Output

`group_members.csv` has one row per group member:

| column | meaning |
| --- | --- |
| `group` | group subject (the group JID when the server sent no subject) |
| `self-given name` | the display name the member chose for themselves, when the group metadata includes one |
| `name given by me` | the contact name saved in this account's address book, when known |
| `phone number` | E.164-style `+<digits>`, when a phone number could be resolved for the member |

Fields are RFC 4180 quoted when needed (commas, quotes, line breaks). Empty
fields mean the information was not available.

Saved contact names come from WhatsApp's `contact` app-state mutations; phone
numbers for LID-addressed groups come from the group metadata plus the
LID↔phone cache. Some members may therefore have blank name or phone columns.

## Session data

Each run creates a fresh temporary session database (under the system temp
directory) and removes it on exit. That is deliberate: it guarantees a QR code
on every run and a full contact sync, and it keeps no pairing credentials on
disk afterwards. The only file the tool leaves behind is the CSV.
