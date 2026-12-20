use super::{CliError, Command, File, IsolationReport, Path, unavailable};
use std::ffi::CStr;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::OpenOptionsExt;

const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1;
const LANDLOCK_RULE_PATH_BENEATH: u32 = 1;
const EXECUTE: u64 = 1;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;
// ABI 1 covers bits 0..=12; ABI 2 adds REFER (bit 13); ABI 3+ adds TRUNCATE (bit 14).
fn handled_fs_for_abi(abi: libc::c_long) -> Option<u64> {
    match abi {
        ..=0 => None,
        1 => Some((1 << 13) - 1),
        2 => Some((1 << 14) - 1),
        _ => Some((1 << 15) - 1),
    }
}

#[repr(C, packed)]
struct PathBeneath {
    allowed_access: u64,
    parent_fd: i32,
}

fn add_rule(ruleset: &OwnedFd, file: &File, allowed_access: u64) -> Result<(), CliError> {
    let rule = PathBeneath {
        allowed_access,
        parent_fd: file.as_raw_fd(),
    };
    // SAFETY: the packed UAPI structure and both descriptors outlive the syscall.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_landlock_add_rule,
            ruleset.as_raw_fd(),
            LANDLOCK_RULE_PATH_BENEATH,
            &rule,
            0u32,
        )
    };
    if rc != 0 {
        return Err(unavailable("Landlock path rule rejected"));
    }
    Ok(())
}

fn ruleset(binary: &File, scratch: &Path) -> Result<(OwnedFd, i32), CliError> {
    // SAFETY: the ABI version query requires a null attribute pointer and zero size.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<u8>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    let Some(handled_fs) = handled_fs_for_abi(abi) else {
        return Err(unavailable("Landlock ABI 1 or newer required"));
    };

    // SAFETY: the original ruleset_attr consists of a single u64 handled_access_fs.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &handled_fs,
            size_of::<u64>(),
            0u32,
        )
    };
    if fd < 0 {
        return Err(unavailable("Landlock ruleset creation failed"));
    }
    // SAFETY: the successful syscall returned an exclusively owned open descriptor.
    let rules = unsafe { OwnedFd::from_raw_fd(fd as i32) };
    add_rule(&rules, binary, READ_FILE | EXECUTE)?;
    let scratch = File::open(scratch).map_err(|_| unavailable("cannot open scratch directory"))?;
    add_rule(&rules, &scratch, handled_fs & !EXECUTE)?;

    // Grant execution only to the checked inode and system dynamic loaders.
    #[cfg(target_arch = "x86_64")]
    let loaders = ["/lib64/ld-linux-x86-64.so.2", "/lib/ld-musl-x86_64.so.1"];
    #[cfg(target_arch = "aarch64")]
    let loaders = ["/lib/ld-linux-aarch64.so.1", "/lib/ld-musl-aarch64.so.1"];
    let paths = [
        "/lib",
        "/lib64",
        "/usr/lib",
        "/usr/lib64",
        "/etc/ld.so.cache",
    ];
    for path in paths.into_iter().chain(loaders) {
        let file = match File::options()
            .read(true)
            .custom_flags(libc::O_PATH)
            .open(path)
        {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Err(unavailable("cannot open system runtime path")),
        };
        let access = if loaders.contains(&path) {
            READ_FILE | EXECUTE
        } else if path == "/etc/ld.so.cache" {
            READ_FILE
        } else {
            READ_FILE | READ_DIR
        };
        add_rule(&rules, &file, access)?;
    }
    Ok((rules, abi as i32))
}

fn filter() -> Vec<libc::sock_filter> {
    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xc000_003e; // AUDIT_ARCH_X86_64
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xc000_00b7; // AUDIT_ARCH_AARCH64
    const DENY: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
    let insn = |code: u32, jt, jf, k| libc::sock_filter {
        code: code as u16,
        jt,
        jf,
        k,
    };
    let load = libc::BPF_LD | libc::BPF_W | libc::BPF_ABS;
    let equal = libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K;
    let ret = libc::BPF_RET | libc::BPF_K;
    let mut filter = vec![
        insn(load, 0, 0, 4), // seccomp_data.arch
        insn(equal, 1, 0, ARCH),
        insn(ret, 0, 0, libc::SECCOMP_RET_KILL_PROCESS),
        insn(load, 0, 0, 0), // seccomp_data.nr
        // x32 shares AUDIT_ARCH_X86_64 but uses a separate syscall table.
        insn(
            libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K,
            0,
            1,
            0x4000_0000,
        ),
        insn(ret, 0, 0, DENY),
    ];
    for nr in [
        libc::SYS_ptrace,
        libc::SYS_mount,
        libc::SYS_umount2,
        libc::SYS_kexec_load,
        libc::SYS_reboot,
        libc::SYS_swapon,
        libc::SYS_swapoff,
        libc::SYS_init_module,
        libc::SYS_finit_module,
        libc::SYS_delete_module,
        libc::SYS_bpf,
        libc::SYS_userfaultfd,
        libc::SYS_io_uring_setup,
        libc::SYS_keyctl,
        libc::SYS_add_key,
        libc::SYS_request_key,
        libc::SYS_perf_event_open,
        libc::SYS_setns,
        libc::SYS_unshare,
    ] {
        filter.push(insn(equal, 0, 1, nr as u32));
        filter.push(insn(ret, 0, 0, DENY));
    }
    filter.push(insn(ret, 0, 0, libc::SECCOMP_RET_ALLOW));
    filter
}

struct Sandbox {
    rules: OwnedFd,
    abi: i32,
    uid: String,
    gid: String,
    filter: Vec<libc::sock_filter>,
}

fn write_map(path: &CStr, value: &[u8]) -> bool {
    // SAFETY: the path is NUL terminated. Write reads only the provided slice,
    // and the descriptor is local to this child and closed exactly once.
    unsafe {
        let fd = libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
        if fd < 0 {
            return false;
        }
        let written = libc::write(fd, value.as_ptr().cast(), value.len());
        libc::close(fd);
        written == value.len() as isize
    }
}

impl Sandbox {
    fn prepare(binary: &File, scratch: &Path) -> Result<Self, CliError> {
        let (rules, abi) = ruleset(binary, scratch)?;
        // SAFETY: these credential queries take no pointers or arguments.
        let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
        Ok(Self {
            rules,
            abi,
            uid: format!("1000 {uid} 1\n"),
            gid: format!("1000 {gid} 1\n"),
            filter: filter(),
        })
    }

    // Shared by the probe and pre_exec. No locks, allocation, or destructors
    // between fork and exec. Numeric failures also fit in an exit status.
    fn apply(&mut self, probe: bool) -> Result<(), i32> {
        let mut flags =
            libc::CLONE_NEWUSER | libc::CLONE_NEWNET | libc::CLONE_NEWIPC | libc::CLONE_NEWUTS;
        if probe {
            flags |= libc::CLONE_NEWPID;
        }
        // SAFETY: only called in a forked single-threaded child, never the runner.
        if unsafe { libc::unshare(flags) } != 0 {
            return Err(1);
        }
        if !write_map(c"/proc/self/setgroups", b"deny")
            || !write_map(c"/proc/self/uid_map", self.uid.as_bytes())
            || !write_map(c"/proc/self/gid_map", self.gid.as_bytes())
        {
            return Err(2);
        }
        // SAFETY: PR_SET_NO_NEW_PRIVS takes one flag and three zero arguments.
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err(3);
        }
        // SAFETY: rules owns the prepared descriptor for the duration of this call.
        if unsafe {
            libc::syscall(
                libc::SYS_landlock_restrict_self,
                self.rules.as_raw_fd(),
                0u32,
            )
        } != 0
        {
            return Err(4);
        }
        let program = libc::sock_fprog {
            len: self.filter.len() as u16,
            filter: self.filter.as_mut_ptr(),
        };
        // SAFETY: the fixed-size instruction list fits u16, and both the list
        // and program stay live and immobile while the kernel copies them.
        if unsafe {
            libc::prctl(
                libc::PR_SET_SECCOMP,
                libc::SECCOMP_MODE_FILTER,
                &program,
                0,
                0,
            )
        } != 0
        {
            return Err(5);
        }
        Ok(())
    }
}

pub(super) fn configure(cmd: &mut Command, binary: &File, scratch: &Path) -> Result<(), CliError> {
    let mut sandbox = Sandbox::prepare(binary, scratch)?;
    // SAFETY: apply only invokes child-local OS primitives on preallocated data.
    // A distinct errno propagates isolation failure through Command's exec pipe.
    unsafe {
        cmd.pre_exec(move || {
            sandbox
                .apply(false)
                .map_err(|_| io::Error::from_raw_os_error(libc::ENOTRECOVERABLE))
        });
    }
    Ok(())
}

pub(super) fn probe() -> Result<IsolationReport, CliError> {
    let scratch = tempfile::Builder::new()
        .prefix("flows-cli-probe-")
        .tempdir()
        .map_err(|_| unavailable("cannot prepare probe scratch directory"))?;
    let binary =
        File::open("/proc/self/exe").map_err(|_| unavailable("probe executable unavailable"))?;
    let mut sandbox = Sandbox::prepare(&binary, scratch.path())?;
    // SAFETY: the child uses only the preallocated syscall path and _exit.
    // It never unwinds, runs Rust destructors, or changes the parent namespaces.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(unavailable("cannot fork sandbox probe"));
    }
    if pid == 0 {
        let code = sandbox.apply(true).err().unwrap_or(0);
        // SAFETY: terminate only this disposable child without running exit handlers.
        unsafe {
            libc::_exit(code);
        }
    }
    let mut status = 0;
    loop {
        // SAFETY: pid identifies this probe child and status is writable.
        if unsafe { libc::waitpid(pid, &mut status, 0) } == pid {
            break;
        }
        if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return Err(unavailable("cannot reap sandbox probe"));
        }
    }
    if !libc::WIFEXITED(status) {
        return Err(unavailable("probe terminated by signal"));
    }
    match libc::WEXITSTATUS(status) {
        0 => Ok(IsolationReport {
            platform: "linux",
            namespaces_supported: true,
            no_new_privs_supported: true,
            landlock_abi_version: Some(sandbox.abi),
            seccomp_supported: true,
            enforced: true,
            details: "all layers installed in probe child".into(),
        }),
        1 => Err(unavailable("namespace creation failed")),
        2 => Err(unavailable("namespace ID mapping failed")),
        3 => Err(unavailable("no_new_privs failed")),
        4 => Err(unavailable("Landlock enforcement failed")),
        _ => Err(unavailable("seccomp filter failed")),
    }
}
