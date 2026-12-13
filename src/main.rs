//! One-shot WhatsApp group-member extractor.
//!
//! Start it in a terminal, scan the QR code with the phone, and it writes
//! `group_members.csv` next to the binary and exits. A fresh, temporary
//! session database is used on every run so pairing (and the initial app-state
//! sync that carries saved contact names) always happens.

use std::{
    collections::HashMap,
    fs::File,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result};
use qrcode::{QrCode, render::unicode};
use tokio::sync::watch;
use whatsapp_rust::{GroupMetadata, GroupParticipant, IqError, prelude::*};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(300);
const STARTUP_SYNC_TIMEOUT: Duration = Duration::from_secs(45);
/// Contact mutations arrive as app-state patches are decoded. Give the full
/// sync a floor to start, then consider the book settled once nothing new has
/// arrived for a while.
const SETTLE_MIN: Duration = Duration::from_secs(10);
const SETTLE_QUIET: Duration = Duration::from_secs(4);
const SETTLE_MAX: Duration = Duration::from_secs(120);
const CSV_NAME: &str = "group_members.csv";

/// Politeness delay between group metadata IQs, and the wait after a 429.
/// Both are overridable for testing or for accounts with a very large roster.
const DEFAULT_BETWEEN_GROUPS: Duration = Duration::from_secs(3);
const DEFAULT_RATE_LIMIT_WAIT: Duration = Duration::from_secs(60);
const DEFAULT_RATE_LIMIT_RETRIES: u32 = 5;

#[derive(Clone, Copy)]
struct Throttle {
    between_groups: Duration,
    rate_limit_wait: Duration,
    max_retries: u32,
}

impl Throttle {
    fn from_env() -> Self {
        Self {
            between_groups: env_secs("MEMBER_EXTRACTOR_GROUP_DELAY_SECS", DEFAULT_BETWEEN_GROUPS),
            rate_limit_wait: env_secs(
                "MEMBER_EXTRACTOR_RATE_LIMIT_WAIT_SECS",
                DEFAULT_RATE_LIMIT_WAIT,
            ),
            max_retries: env_u32(
                "MEMBER_EXTRACTOR_RATE_LIMIT_RETRIES",
                DEFAULT_RATE_LIMIT_RETRIES,
            ),
        }
    }
}

fn env_secs(name: &str, default: Duration) -> Duration {
    std::env::var(name)
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .map(Duration::from_secs)
        .unwrap_or(default)
}

fn env_u32(name: &str, default: u32) -> u32 {
    std::env::var(name)
        .ok()
        .and_then(|raw| raw.parse::<u32>().ok())
        .unwrap_or(default)
}

/// Detect WhatsApp's `429 rate-overlimit` both in the typed IQ error and in
/// wrapped forms (e.g. a coalesced group query reports the underlying failure
/// as a string inside `GroupError::Internal`). The server's own `backoff`, when
/// present, is returned so we never retry sooner than it asked.
fn rate_limit_hint(error: &(dyn std::error::Error + 'static)) -> Option<Duration> {
    let mut current = Some(error);
    while let Some(err) = current {
        if let Some(iq) = err.downcast_ref::<IqError>()
            && let IqError::ServerError {
                code,
                text,
                backoff,
                ..
            } = iq
            && (*code == 429 || text.eq_ignore_ascii_case("rate-overlimit"))
        {
            return Some(
                backoff
                    .map(|s| Duration::from_secs(u64::from(s)))
                    .unwrap_or_default(),
            );
        }
        let message = err.to_string();
        if message.contains("429") && message.contains("rate-overlimit") {
            return Some(Duration::ZERO);
        }
        current = err.source();
    }
    None
}

/// Fetch one group's metadata, backing off and retrying on rate limiting.
async fn fetch_metadata_with_backoff(
    client: &Client,
    jid: &Jid,
    name: &str,
    throttle: Throttle,
) -> Result<GroupMetadata> {
    let mut attempt = 0;
    loop {
        attempt += 1;
        match client.groups().fetch_metadata(jid).await {
            Ok(metadata) => return Ok(metadata),
            Err(err) => {
                let Some(server_wait) = rate_limit_hint(&err) else {
                    return Err(err.into());
                };
                if attempt > throttle.max_retries {
                    return Err(anyhow::anyhow!(
                        "group {name:?} is still rate limited after {} retries: {err}",
                        throttle.max_retries
                    ));
                }
                let wait = throttle.rate_limit_wait.max(server_wait);
                eprintln!(
                    "warning: group {name:?}: rate limited (429); waiting {}s before attempt {}/{}",
                    wait.as_secs(),
                    attempt + 1,
                    throttle.max_retries + 1,
                );
                tokio::time::sleep(wait).await;
            }
        }
    }
}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("error: {err:#}");
        std::process::exit(1);
    }
}

async fn run() -> Result<()> {
    let _ = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn"))
        .format_timestamp(None)
        .try_init();

    let output = output_path()?;
    // A throwaway store: this tool is meant to be paired anew each time, and a
    // first pair triggers the full contact app-state sync we need for the
    // "name given by me" column.
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let session_dir =
        std::env::temp_dir().join(format!("member-extractor-{}-{unique}", std::process::id()));
    std::fs::create_dir_all(&session_dir).context("creating the temporary session directory")?;
    let db_path = session_dir.join("session.sqlite");
    let db_path = db_path
        .to_str()
        .context("temporary session path is not valid UTF-8")?;

    eprintln!("WhatsApp group member extractor");
    eprintln!("  output: {output:?}");
    eprintln!("Waiting for QR code pairing (scan with WhatsApp > Linked Devices)...");

    let store = SqliteStore::open(db_path)
        .await
        .context("opening the temporary SQLite store")?;

    let (connected_tx, connected_rx) = watch::channel(false);
    let contacts = Arc::new(Mutex::new(ContactBook::default()));
    let push_names = Arc::new(Mutex::new(ContactBook::default()));

    let bot = Bot::builder()
        .with_backend(store)
        .on_qr_code(|code, timeout| async move {
            print_qr(&code, timeout);
        })
        .on_event_for(
            &[
                EventKind::Connected,
                EventKind::ContactUpdate,
                EventKind::ContactRemoved,
                EventKind::HistorySync,
                EventKind::Messages,
            ],
            {
                let connected_tx = connected_tx.clone();
                let contacts = Arc::clone(&contacts);
                let push_names = Arc::clone(&push_names);
                move |event, _client| {
                    match &*event {
                        Event::Connected(_) => {
                            let _ = connected_tx.send(true);
                            eprintln!("Paired and connected. Syncing account data...");
                        }
                        Event::ContactUpdate(update) => {
                            // App-state `contact` mutations are the only place
                            // the name this account saved for a person shows
                            // up. WA Web prefers full name, then first name.
                            let name = update
                                .action
                                .full_name
                                .as_deref()
                                .or(update.action.first_name.as_deref())
                                .filter(|name| !name.trim().is_empty())
                                .map(str::to_owned);
                            contacts.lock().unwrap_or_else(|p| p.into_inner()).apply(
                                &update.jid,
                                update.action.lid_jid.as_deref(),
                                update.action.pn_jid.as_deref(),
                                name,
                            );
                        }
                        Event::ContactRemoved(update) => {
                            contacts
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .remove(&update.jid);
                        }
                        Event::HistorySync(sync) => {
                            if let Some(history) = sync.get() {
                                let mut book = push_names.lock().unwrap_or_else(|p| p.into_inner());
                                for entry in &history.pushnames {
                                    if let (Some(id), Some(name)) =
                                        (entry.id.as_deref(), entry.pushname.as_deref())
                                        && !name.trim().is_empty()
                                        && let Ok(jid) = id.parse::<Jid>()
                                    {
                                        book.apply(&jid, None, None, Some(name.to_owned()));
                                    }
                                }
                            }
                        }
                        Event::Messages(_) => {
                            let mut book = push_names.lock().unwrap_or_else(|p| p.into_inner());
                            for msg in event.messages() {
                                if !msg.info.push_name.trim().is_empty() {
                                    book.apply(
                                        &msg.info.source.sender,
                                        None,
                                        None,
                                        Some(msg.info.push_name.to_string()),
                                    );
                                }
                            }
                        }
                        _ => {}
                    }
                    async {}
                }
            },
        )
        .build()
        .await
        .context("building the WhatsApp client")?;

    let handle = bot.spawn();
    let client = handle.client();

    wait_for_connection(connected_rx).await?;
    let connected_at = tokio::time::Instant::now();

    // Best effort: the startup drain/history sync is not a prerequisite for
    // group metadata, but waiting keeps the account in a settled state before
    // we start sending IQs.
    if let Err(err) = client.wait_for_startup_sync(STARTUP_SYNC_TIMEOUT).await {
        eprintln!("note: startup sync did not settle: {err}");
    }
    wait_for_contacts_to_settle(&contacts, &push_names, connected_at).await;

    eprintln!("Reading groups and members...");
    let (rows, group_count) = extract(&client, &contacts, &push_names, Throttle::from_env()).await?;
    write_csv(&output, &rows).context("writing the CSV file")?;

    eprintln!(
        "Wrote {} member rows from {group_count} groups to {}",
        rows.len(),
        output.display()
    );

    match tokio::time::timeout(Duration::from_secs(15), handle.shutdown()).await {
        Ok(report) if report.is_clean() => {}
        Ok(report) => eprintln!("warning: shutdown was not clean: {report:?}"),
        Err(_) => eprintln!("warning: timed out waiting for the bot to shut down"),
    }
    drop(client);
    // Ignore cleanup failures: the OS reclaims the directory's contents on the
    // next boot, and a leftover temp DB never affects the CSV we just wrote.
    let _ = std::fs::remove_dir_all(&session_dir);
    Ok(())
}

/// Render the raw QR payload as a scannable block-character QR code, with the
/// payload printed underneath as a fallback for terminals without Unicode.
fn print_qr(code: &str, timeout: Duration) {
    println!(
        "\nScan this QR code within {} seconds:\n",
        timeout.as_secs()
    );
    match QrCode::new(code) {
        Ok(qr) => println!(
            "{}\n",
            qr.render::<unicode::Dense1x2>().quiet_zone(true).build()
        ),
        Err(err) => println!("(could not render QR: {err})\npayload: {code}\n"),
    }
    let _ = std::io::stdout().flush();
}

async fn wait_for_connection(mut connected: watch::Receiver<bool>) -> Result<()> {
    tokio::time::timeout(CONNECT_TIMEOUT, async {
        while !*connected.borrow() {
            connected
                .changed()
                .await
                .context("connection notification channel closed")?;
        }
        Ok::<(), anyhow::Error>(())
    })
    .await
    .context("timed out waiting for QR code pairing")??;
    Ok(())
}

/// Wait until app-state contact patches and push-name updates stop arriving (or until the cap).
async fn wait_for_contacts_to_settle(
    contacts: &Arc<Mutex<ContactBook>>,
    push_names: &Arc<Mutex<ContactBook>>,
    connected_at: tokio::time::Instant,
) {
    let started = tokio::time::Instant::now();
    let mut seen = (
        contacts.lock().unwrap_or_else(|p| p.into_inner()).updates,
        push_names.lock().unwrap_or_else(|p| p.into_inner()).updates,
    );
    let mut last_change = tokio::time::Instant::now();
    loop {
        let quiet = last_change.elapsed() >= SETTLE_QUIET;
        let warmed_up = connected_at.elapsed() >= SETTLE_MIN;
        if (quiet && warmed_up) || started.elapsed() >= SETTLE_MAX {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
        let current = (
            contacts.lock().unwrap_or_else(|p| p.into_inner()).updates,
            push_names.lock().unwrap_or_else(|p| p.into_inner()).updates,
        );
        if current != seen {
            seen = current;
            last_change = tokio::time::Instant::now();
        }
    }
}

#[derive(Default, Clone)]
struct ContactBook {
    /// Identity key -> (sequence of last update, name or `None` for removed).
    entries: HashMap<String, (u64, Option<String>)>,
    seq: u64,
    updates: u64,
}

impl ContactBook {
    fn apply(&mut self, jid: &Jid, lid: Option<&str>, pn: Option<&str>, name: Option<String>) {
        self.seq += 1;
        for key in identity_keys(jid, lid, pn) {
            self.entries.insert(key, (self.seq, name.clone()));
        }
        self.updates += 1;
    }

    fn remove(&mut self, jid: &Jid) {
        self.seq += 1;
        for key in identity_keys(jid, None, None) {
            self.entries.insert(key, (self.seq, None));
        }
        self.updates += 1;
    }

    /// Follow the newest mutation for any of a person's aliases.
    fn name(&self, keys: &[String]) -> Option<String> {
        let mut best: Option<(u64, &Option<String>)> = None;
        for key in keys {
            if let Some((seq, name)) = self.entries.get(key)
                && best.is_none_or(|(current, _)| *seq > current)
            {
                best = Some((*seq, name));
            }
        }
        best.and_then(|(_, name)| name.clone())
    }
}

/// Keys under which an app-state contact mutation can be found. Both the
/// phone-number and LID aliases are stored; group participants may expose
/// either one, so a lookup tries all of them.
fn identity_keys(jid: &Jid, lid: Option<&str>, pn: Option<&str>) -> Vec<String> {
    let mut keys = Vec::new();
    if jid.is_pn() || jid.server.is_pn_family() {
        push_key(&mut keys, "pn", jid.user.as_str());
    }
    if jid.is_lid() || jid.server.is_lid_family() {
        push_key(&mut keys, "lid", jid.user.as_str());
    }
    if let Some(pn) = pn {
        push_key(&mut keys, "pn", pn);
    }
    if let Some(lid) = lid {
        push_key(&mut keys, "lid", lid);
    }
    keys
}

fn push_key(keys: &mut Vec<String>, prefix: &str, user: &str) {
    let user = user.strip_prefix('+').unwrap_or(user);
    if user.is_empty() {
        return;
    }
    let key = format!("{prefix}:{user}");
    if !keys.contains(&key) {
        keys.push(key);
    }
}

struct Row {
    group: String,
    self_name: String,
    saved_name: String,
    phone: String,
}

async fn extract(
    client: &Client,
    contacts: &Arc<Mutex<ContactBook>>,
    push_names: &Arc<Mutex<ContactBook>>,
    throttle: Throttle,
) -> Result<(Vec<Row>, usize)> {
    let mut groups = client
        .groups()
        .list_participating()
        .await
        .context("listing the groups this account participates in")?;
    groups.sort_by(|a, b| {
        a.subject
            .as_deref()
            .unwrap_or_default()
            .cmp(b.subject.as_deref().unwrap_or_default())
            .then_with(|| a.id.to_string().cmp(&b.id.to_string()))
    });

    // Own the names before the first await: a std MutexGuard must never be
    // held across one (event callbacks lock the same book on executor tasks).
    let book = contacts.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let push_names_book = push_names.lock().unwrap_or_else(|p| p.into_inner()).clone();
    eprintln!(
        "Collected {} contact entries and {} push-name entries",
        book.entries.len(),
        push_names_book.entries.len()
    );
    let mut rows = Vec::new();
    let mut group_count = 0;
    for (index, group) in groups.into_iter().enumerate() {
        if index > 0 {
            tokio::time::sleep(throttle.between_groups).await;
        }
        let group_name = group
            .subject
            .clone()
            .unwrap_or_else(|| group.id.to_string());
        let mut meta =
            match fetch_metadata_with_backoff(client, &group.id, &group_name, throttle).await {
                Ok(meta) => meta,
                Err(err) => {
                    eprintln!("warning: skipping group {group_name:?}: {err:#}");
                    continue;
                }
            };
        // `fetch_metadata` deliberately omits PN backfill for LID groups.
        client
            .groups()
            .resolve_participant_addresses(&mut meta)
            .await;
        if let Some(expected) = meta.participant_count
            && meta.participants.len() < expected as usize
        {
            eprintln!(
                "warning: group {group_name:?} returned {} of {expected} members",
                meta.participants.len()
            );
        }

        group_count += 1;
        for participant in &meta.participants {
            let phone = phone_number(client, participant).await;
            let keys = contact_keys(client, participant, phone.as_deref()).await;
            let self_name = resolve_self_name(&push_names_book, &keys, participant);
            let saved_name = book.name(&keys).unwrap_or_default();

            rows.push(Row {
                group: meta.subject.clone().unwrap_or(group_name.clone()),
                self_name,
                saved_name,
                phone: phone.map_or_else(String::new, |digits| format!("+{digits}")),
            });
        }
    }

    rows.sort_by(|a, b| {
        a.group
            .cmp(&b.group)
            .then_with(|| a.saved_name.cmp(&b.saved_name))
            .then_with(|| a.self_name.cmp(&b.self_name))
            .then_with(|| a.phone.cmp(&b.phone))
    });
    Ok((rows, group_count))
}

fn resolve_self_name(
    push_names: &ContactBook,
    keys: &[String],
    participant: &GroupParticipant,
) -> String {
    push_names
        .name(keys)
        .or_else(|| {
            participant
                .details
                .as_ref()
                .and_then(|details| details.display_name.as_deref())
                .filter(|name| !name.trim().is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_default()
}

/// Bare E.164 digits (no `+`) for a participant, resolving LIDs via the
/// client's LID↔PN cache/backend when the server did not include a PN.
async fn phone_number(client: &Client, participant: &GroupParticipant) -> Option<String> {
    if let Some(pn) = &participant.phone_number {
        let digits: String = pn.user.chars().filter(char::is_ascii_digit).collect();
        if !digits.is_empty() {
            return Some(digits);
        }
    }
    if participant.jid.is_pn() {
        let digits: String = participant
            .jid
            .user
            .chars()
            .filter(char::is_ascii_digit)
            .collect();
        if !digits.is_empty() {
            return Some(digits);
        }
    }
    let lid = participant
        .lid
        .as_ref()
        .filter(|jid| jid.is_lid())
        .or_else(|| participant.jid.is_lid().then_some(&participant.jid))?;
    match client.get_lid_pn_entry(lid).await {
        Ok(Some(entry)) => Some(entry.phone_number.to_string()),
        Ok(None) => None,
        Err(err) => {
            eprintln!("warning: could not resolve phone number for {lid}: {err}");
            None
        }
    }
}

/// All aliases to try in the saved-contact book for one participant.
async fn contact_keys(
    client: &Client,
    participant: &GroupParticipant,
    phone: Option<&str>,
) -> Vec<String> {
    let mut keys = Vec::new();
    if let Some(phone) = phone {
        push_key(&mut keys, "pn", phone);
        // A contact saved under a LID should still match a participant that
        // only exposes the phone number.
        if let Ok(Some(entry)) = client.get_lid_pn_entry(&Jid::pn(phone)).await {
            push_key(&mut keys, "lid", entry.lid.as_ref());
        }
    }
    if let Some(lid) = &participant.lid {
        push_key(&mut keys, "lid", lid.user.as_str());
    }
    if participant.jid.is_lid() {
        push_key(&mut keys, "lid", participant.jid.user.as_str());
    }
    if participant.jid.is_pn() {
        push_key(&mut keys, "pn", participant.jid.user.as_str());
    }
    keys
}

fn output_path() -> Result<PathBuf> {
    let exe = std::env::current_exe().context("locating the running binary")?;
    Ok(exe
        .parent()
        .context("binary has no parent directory")?
        .join(CSV_NAME))
}

/// Minimal RFC 4180 quoting: quote fields containing a comma, quote or line
/// break, and double any embedded quotes.
fn csv_field(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_owned()
    }
}

fn write_csv(path: &Path, rows: &[Row]) -> Result<()> {
    let file = File::create(path).with_context(|| format!("creating {}", path.display()))?;
    let mut writer = BufWriter::new(file);
    writeln!(
        writer,
        "group,self-given name,name given by me,phone number"
    )?;
    for row in rows {
        writeln!(
            writer,
            "{},{},{},{}",
            csv_field(&row.group),
            csv_field(&row.self_name),
            csv_field(&row.saved_name),
            csv_field(&row.phone),
        )?;
    }
    writer.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt;

    #[derive(Debug)]
    struct ErrorMessage(&'static str);

    impl fmt::Display for ErrorMessage {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(self.0)
        }
    }

    impl std::error::Error for ErrorMessage {}

    #[test]
    fn detects_rate_limit_in_wrapped_error_text() {
        let err = ErrorMessage(
            "group query failed on a shared attempt: received a server error response: \
             code=429, text=rate-overlimit, class=None, backoff=None",
        );
        assert_eq!(rate_limit_hint(&err), Some(Duration::ZERO));
        assert_eq!(rate_limit_hint(&ErrorMessage("IQ request timed out")), None);
    }

    #[test]
    fn csv_escaping() {
        assert_eq!(csv_field("plain"), "plain");
        assert_eq!(csv_field("a,b"), "\"a,b\"");
        assert_eq!(csv_field("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(csv_field("line\nbreak"), "\"line\nbreak\"");
    }

    #[test]
    fn saved_name_uses_the_newest_alias_mutation() {
        let mut book = ContactBook::default();
        book.apply(&Jid::pn("12025550111"), None, None, Some("Old".into()));
        book.apply(
            &Jid::lid("100000001"),
            Some("100000001"),
            Some("12025550111"),
            Some("New".into()),
        );
        assert_eq!(
            book.name(&["pn:12025550111".into(), "lid:100000001".into()]),
            Some("New".into())
        );
    }

    #[test]
    fn self_name_resolves_from_push_names_and_falls_back_to_display_name() {
        let mut push_names = ContactBook::default();
        push_names.apply(&Jid::pn("12025550111"), None, None, Some("Alice".into()));

        let participant = GroupParticipant::new(Jid::pn("12025550111"));
        assert_eq!(
            resolve_self_name(&push_names, &["pn:12025550111".into()], &participant),
            "Alice"
        );

        let mut with_details = GroupParticipant::new(Jid::pn("12025550222"));
        let mut details = whatsapp_rust::wacore::iq::groups::GroupParticipantDetails::default();
        details.display_name = Some("Bob".into());
        with_details.details = Some(Box::new(details));
        assert_eq!(
            resolve_self_name(&push_names, &["pn:12025550222".into()], &with_details),
            "Bob"
        );

        let empty = GroupParticipant::new(Jid::pn("12025550333"));
        assert_eq!(
            resolve_self_name(&push_names, &["pn:12025550333".into()], &empty),
            ""
        );
    }
}
