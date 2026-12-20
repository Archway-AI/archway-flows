//! One private journal per runner queue. Terminal results stay pending until
//! the ledger acknowledges them and the corresponding seal is durable.
use crate::{CliError, now_unix};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::os::unix::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawFd,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::RwLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JournalState {
    Started,
    Succeeded,
    Failed,
    TimedOut,
    Unknown,
    Sealed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub run_id: String,
    pub action_id: String,
    pub org_id: String,
    pub binary_id: String,
    pub payload_sha256: String,
    pub state: JournalState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub started_at_unix: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_unix: Option<u64>,
}

// Keep the JSONL format and the public JournalEntry constructor compatible
// with callers and journals that predate persisted capture metadata.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Record {
    #[serde(flatten)]
    pub entry: JournalEntry,
    #[serde(default)]
    pub stdout_truncated: bool,
    #[serde(default)]
    pub stderr_truncated: bool,
}

impl From<JournalEntry> for Record {
    fn from(entry: JournalEntry) -> Self {
        Self {
            entry,
            stdout_truncated: false,
            stderr_truncated: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterruptedRun {
    pub run_id: String,
    pub action_id: String,
    pub org_id: String,
    pub binary_id: String,
    pub payload_sha256: String,
    pub started_at_unix: u64,
    pub recovered_at_unix: u64,
    pub state: JournalState,
    pub exit_code: Option<i32>,
}

impl InterruptedRun {
    pub(crate) fn new(entry: JournalEntry, recovered_at_unix: u64) -> Self {
        Self {
            run_id: entry.run_id,
            action_id: entry.action_id,
            org_id: entry.org_id,
            binary_id: entry.binary_id,
            payload_sha256: entry.payload_sha256,
            started_at_unix: entry.started_at_unix,
            recovered_at_unix,
            state: entry.state,
            exit_code: entry.exit_code,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RunJournal {
    path: PathBuf,
    // Shared by runners and direct scans using clones of this queue's journal.
    pub(crate) gate: Arc<RwLock<()>>,
}

impl RunJournal {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            gate: Arc::default(),
        }
    }

    pub fn append(&self, entry: &JournalEntry) -> Result<(), CliError> {
        if entry.state == JournalState::Sealed {
            return Err(CliError::Journal);
        }
        self.append_record(&entry.clone().into())
    }

    pub(crate) fn append_record(&self, record: &Record) -> Result<(), CliError> {
        LockedJournal::open(&self.path)?.append(record)
    }

    pub fn read_entries(&self) -> Result<Vec<JournalEntry>, CliError> {
        Ok(LockedJournal::open(&self.path)?
            .entries()?
            .into_iter()
            .map(|record| record.entry)
            .collect())
    }

    /// Synchronous startup scan. In a Tokio runtime, fail closed if busy
    /// instead of blocking an executor thread needed by an active command.
    pub fn recover_interrupted_runs(&self) -> Result<Vec<InterruptedRun>, CliError> {
        let _guard = if tokio::runtime::Handle::try_current().is_ok() {
            self.gate.try_write().map_err(|_| CliError::Journal)?
        } else {
            self.gate.blocking_write()
        };
        let (now, records) = self.recover(None)?;
        Ok(records
            .into_iter()
            .map(|record| InterruptedRun::new(record.entry, now))
            .collect())
    }

    pub(crate) fn recover(&self, org: Option<&str>) -> Result<(u64, Vec<Record>), CliError> {
        let mut journal = LockedJournal::open(&self.path)?;
        let mut pending = BTreeMap::new();
        for record in journal.entries()? {
            let entry = &record.entry;
            if org.is_some_and(|org| entry.org_id != org) {
                return Err(CliError::TenantMismatch);
            }
            if entry.state == JournalState::Sealed {
                pending.remove(&entry.run_id);
            } else {
                pending.insert(entry.run_id.clone(), record);
            }
        }

        let now = now_unix()?;
        for record in pending.values_mut() {
            if record.entry.state == JournalState::Started {
                record.entry.state = JournalState::Unknown;
                record.entry.finished_at_unix = Some(now);
                record.entry.exit_code = None;
                journal.append(record)?;
            }
        }
        Ok((now, pending.into_values().collect()))
    }
}

struct LockedJournal(File);

impl LockedJournal {
    fn open(path: &Path) -> Result<Self, CliError> {
        let mut options = OpenOptions::new();
        options.read(true).append(true);
        #[cfg(unix)]
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        let (file, created) = match options.create_new(true).open(path) {
            Ok(file) => (file, true),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => (
                options
                    .create_new(false)
                    .open(path)
                    .map_err(|_| CliError::Journal)?,
                false,
            ),
            Err(_) => return Err(CliError::Journal),
        };
        let meta = file.metadata().map_err(|_| CliError::Journal)?;
        if !meta.is_file() {
            return Err(CliError::Journal);
        }
        #[cfg(unix)]
        {
            // SAFETY: geteuid takes no pointers and returns this process's effective UID.
            if meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
                return Err(CliError::Journal);
            }
            // SAFETY: file owns a live fd until the guard's Drop completes.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } != 0 {
                return Err(CliError::Journal);
            }
            if created {
                let parent = path
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or(Path::new("."));
                File::open(parent)
                    .and_then(|dir| dir.sync_all())
                    .map_err(|_| CliError::Journal)?;
            }
        }
        #[cfg(not(unix))]
        let _ = created;
        let mut journal = Self(file);
        journal.repair_tail().map_err(|_| CliError::Journal)?;
        Ok(journal)
    }

    // Only the suffix after the last newline can be a torn append. Scan
    // backward under the exclusive lock, then rewind for strict JSON parsing.
    fn repair_tail(&mut self) -> io::Result<()> {
        let file = &mut self.0;
        let len = file.seek(SeekFrom::End(0))?;
        let mut end = len;
        let mut buffer = [0; 4096];
        while end > 0 {
            let size = end.min(buffer.len() as u64) as usize;
            end -= size as u64;
            file.seek(SeekFrom::Start(end))?;
            file.read_exact(&mut buffer[..size])?;
            if let Some(pos) = buffer[..size].iter().rposition(|&byte| byte == b'\n') {
                end += pos as u64 + 1;
                break;
            }
        }
        if end != len {
            file.set_len(end)?;
            file.sync_all()?;
        }
        file.rewind()
    }

    fn entries(&self) -> Result<Vec<Record>, CliError> {
        BufReader::new(&self.0)
            .lines()
            .map(|line| {
                serde_json::from_str(&line.map_err(|_| CliError::Journal)?)
                    .map_err(|_| CliError::Journal)
            })
            .collect()
    }

    fn append(&mut self, entry: &Record) -> Result<(), CliError> {
        let mut bytes = serde_json::to_vec(entry).map_err(|_| CliError::Journal)?;
        bytes.push(b'\n');
        self.0
            .write_all(&bytes)
            .and_then(|_| self.0.sync_all())
            .map_err(|_| CliError::Journal)
    }
}

#[cfg(unix)]
impl Drop for LockedJournal {
    fn drop(&mut self) {
        // SAFETY: the same open file description still owns the exclusive lock.
        unsafe {
            libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
        }
    }
}
