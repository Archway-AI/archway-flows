//! One private append-only journal per runner queue. Recover at startup,
//! before accepting work. An in-flight command also has only a start record.
use crate::{CliError, now_unix};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::{fs::OpenOptionsExt, io::AsRawFd};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JournalState {
    Started,
    Succeeded,
    Failed,
    TimedOut,
    Unknown,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InterruptedRun {
    pub run_id: String,
    pub action_id: String,
    pub org_id: String,
    pub binary_id: String,
    pub payload_sha256: String,
    pub started_at_unix: u64,
    pub recovered_at_unix: u64,
}

#[derive(Debug, Clone)]
pub struct RunJournal {
    path: PathBuf,
}

impl RunJournal {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn append(&self, entry: &JournalEntry) -> Result<(), CliError> {
        LockedJournal::open(&self.path)?.append(entry)
    }

    pub fn read_entries(&self) -> Result<Vec<JournalEntry>, CliError> {
        LockedJournal::open(&self.path)?.entries()
    }

    pub fn recover_interrupted_runs(&self) -> Result<Vec<InterruptedRun>, CliError> {
        self.recover(None)
    }

    pub(crate) fn recover(&self, org: Option<&str>) -> Result<Vec<InterruptedRun>, CliError> {
        let mut journal = LockedJournal::open(&self.path)?;
        let mut starts = BTreeMap::new();
        let mut terminal = BTreeSet::new();
        for entry in journal.entries()? {
            if org.is_some_and(|org| entry.org_id != org) {
                return Err(CliError::TenantMismatch);
            }
            if entry.state == JournalState::Started {
                starts.insert(entry.run_id.clone(), entry);
            } else {
                terminal.insert(entry.run_id);
            }
        }

        let recovered_at_unix = now_unix()?;
        let mut recovered = Vec::new();
        for (run_id, mut entry) in starts {
            if terminal.contains(&run_id) {
                continue;
            }
            entry.state = JournalState::Unknown;
            entry.finished_at_unix = Some(recovered_at_unix);
            entry.exit_code = None;
            journal.append(&entry)?;
            recovered.push(InterruptedRun {
                run_id,
                action_id: entry.action_id,
                org_id: entry.org_id,
                binary_id: entry.binary_id,
                payload_sha256: entry.payload_sha256,
                started_at_unix: entry.started_at_unix,
                recovered_at_unix,
            });
        }
        Ok(recovered)
    }
}

struct LockedJournal(File);

impl LockedJournal {
    fn open(path: &Path) -> Result<Self, CliError> {
        let mut options = OpenOptions::new();
        options.create(true).read(true).append(true);
        #[cfg(unix)]
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let file = options.open(path).map_err(|_| CliError::Journal)?;
        if !file.metadata().map_err(|_| CliError::Journal)?.is_file() {
            return Err(CliError::Journal);
        }
        #[cfg(unix)]
        {
            // SAFETY: file owns a live fd until the guard's Drop completes.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } != 0 {
                return Err(CliError::Journal);
            }
        }
        Ok(Self(file))
    }

    fn entries(&self) -> Result<Vec<JournalEntry>, CliError> {
        BufReader::new(&self.0)
            .lines()
            .map(|line| {
                serde_json::from_str(&line.map_err(|_| CliError::Journal)?)
                    .map_err(|_| CliError::Journal)
            })
            .collect()
    }

    fn append(&mut self, entry: &JournalEntry) -> Result<(), CliError> {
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
