use super::{CliError, Command, File, IsolationReport, Path, unavailable};
use std::ffi::CStr;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::OpenOptionsExt;

const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1;
const LANDLOCK_RULE_PATH_BENEATH: u32 = 1;
const LANDLOCK_ABI_1_FS: u64 = (1 << 13) - 1;
const LANDLOCK_ACCESS_FS_REFER: u64 = 1 << 13;
const LANDLOCK_ACCESS_FS_TRUNCATE: u64 = 1 << 14;
const LANDLOCK_ACCESS_FS_IOCTL_DEV: u64 = 1 << 15;
const LANDLOCK_SCOPE_SIGNAL: u64 = 1 << 1;
const EXECUTE: u64 = 1;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

impl RulesetAttr {
    fn for_abi(abi: libc::c_long) -> Option<Self> {
        let handled_access_fs = match abi {
            ..=0 => return None,
            1 => LANDLOCK_ABI_1_FS,
            2 => LANDLOCK_ABI_1_FS | LANDLOCK_ACCESS_FS_REFER,
            3 | 4 => LANDLOCK_ABI_1_FS | LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE,
            _ => {
                LANDLOCK_ABI_1_FS
                    | LANDLOCK_ACCESS_FS_REFER
                    | LANDLOCK_ACCESS_FS_TRUNCATE
                    | LANDLOCK_ACCESS_FS_IOCTL_DEV
            }
        };
        Some(Self {
            handled_access_fs,
            handled_access_net: 0,
            scoped: if abi >= 6 { LANDLOCK_SCOPE_SIGNAL } else { 0 },
        })
    }

    fn scratch_access(&self) -> u64 {
        self.handled_access_fs & !(EXECUTE | LANDLOCK_ACCESS_FS_IOCTL_DEV)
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
    let Some(attr) = RulesetAttr::for_abi(abi) else {
        return Err(unavailable("Landlock ABI 1 or newer required"));
    };

    // Older kernels only need the initial handled_access_fs field.
    let attr_size = if abi >= 6 {
        size_of::<RulesetAttr>()
    } else {
        size_of::<u64>()
    };
    // SAFETY: attr has the UAPI layout, and attr_size never exceeds its size.
    let fd = unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, &attr, attr_size, 0u32) };
    if fd < 0 {
        return Err(unavailable("Landlock ruleset creation failed"));
    }
    // SAFETY: the successful syscall returned an exclusively owned open descriptor.
    let rules = unsafe { OwnedFd::from_raw_fd(fd as i32) };
    add_rule(&rules, binary, READ_FILE | EXECUTE)?;
    let scratch = File::open(scratch).map_err(|_| unavailable("cannot open scratch directory"))?;
    add_rule(&rules, &scratch, attr.scratch_access())?;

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

#[cfg(target_arch = "x86_64")]
const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
#[cfg(target_arch = "aarch64")]
const AUDIT_ARCH_AARCH64: u32 = 0xc000_00b7;

#[cfg(target_arch = "x86_64")]
const ARCH: u32 = AUDIT_ARCH_X86_64;
#[cfg(target_arch = "aarch64")]
const ARCH: u32 = AUDIT_ARCH_AARCH64;

const SECCOMP_DATA_NR_OFFSET: u32 = 0;
const SECCOMP_DATA_ARCH_OFFSET: u32 = 4;

fn filter() -> Vec<libc::sock_filter> {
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
        insn(load, 0, 0, SECCOMP_DATA_ARCH_OFFSET),
        insn(equal, 1, 0, ARCH),
        insn(ret, 0, 0, libc::SECCOMP_RET_KILL_PROCESS),
        insn(load, 0, 0, SECCOMP_DATA_NR_OFFSET),
        // x32 shares AUDIT_ARCH_X86_64 but uses a separate syscall table.
        insn(
            libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K,
            0,
            1,
            0x4000_0000,
        ),
        insn(ret, 0, 0, DENY),
        // glibc retries with clone only for ENOSYS.
        insn(equal, 0, 1, libc::SYS_clone3 as u32),
        insn(ret, 0, 0, libc::SECCOMP_RET_ERRNO | libc::ENOSYS as u32),
    ];
    for nr in [
        libc::SYS_ptrace,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_pidfd_open,
        libc::SYS_pidfd_getfd,
        libc::SYS_pidfd_send_signal,
        libc::SYS_kcmp,
        libc::SYS_memfd_create,
        libc::SYS_setsid,
        libc::SYS_setpgid,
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
    fn apply(&mut self) -> Result<(), i32> {
        let flags =
            libc::CLONE_NEWUSER | libc::CLONE_NEWNET | libc::CLONE_NEWIPC | libc::CLONE_NEWUTS;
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
        // SAFETY: this changes only the pre-exec child after mapping its IDs.
        if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
            return Err(6);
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
                .apply()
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
        let code = sandbox.apply().err().unwrap_or(0);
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
        6 => Err(unavailable("cannot disable child dumps")),
        _ => Err(unavailable("seccomp filter failed")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn landlock_rights_follow_kernel_abi() {
        assert!(RulesetAttr::for_abi(0).is_none());
        for (abi, bits, scoped) in [
            (1, 13, 0),
            (2, 14, 0),
            (3, 15, 0),
            (4, 15, 0),
            (5, 16, 0),
            (6, 16, 1 << 1),
            (7, 16, 1 << 1),
        ] {
            let attr = RulesetAttr::for_abi(abi).unwrap();
            assert_eq!(attr.handled_access_fs, (1u64 << bits) - 1);
            assert_eq!(attr.handled_access_net, 0);
            assert_eq!(attr.scoped, scoped);
            assert_eq!(attr.scratch_access() & (EXECUTE | (1 << 15)), 0);
        }
    }

    fn decision(nr: libc::c_long) -> u32 {
        let code = filter();
        let mut pc = 0usize;
        let mut acc = 0;
        loop {
            let insn = &code[pc];
            pc += 1;
            let jump = match u32::from(insn.code) {
                op if op == libc::BPF_LD | libc::BPF_W | libc::BPF_ABS => {
                    acc = match insn.k {
                        0 => nr as u32,
                        4 => ARCH,
                        _ => panic!("unexpected seccomp data offset"),
                    };
                    continue;
                }
                op if op == libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K => acc == insn.k,
                op if op == libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K => acc & insn.k != 0,
                op if op == libc::BPF_RET | libc::BPF_K => return insn.k,
                _ => panic!("unexpected BPF instruction"),
            };
            pc += usize::from(if jump { insn.jt } else { insn.jf });
        }
    }

    #[test]
    fn seccomp_denies_process_access_and_group_changes_but_permits_clone_fallback() {
        for nr in [
            libc::SYS_process_vm_readv,
            libc::SYS_process_vm_writev,
            libc::SYS_pidfd_open,
            libc::SYS_pidfd_getfd,
            libc::SYS_pidfd_send_signal,
            libc::SYS_kcmp,
            libc::SYS_memfd_create,
            libc::SYS_setsid,
            libc::SYS_setpgid,
        ] {
            assert_eq!(
                decision(nr),
                libc::SECCOMP_RET_ERRNO | libc::EPERM as u32,
                "{nr}"
            );
        }
        assert_eq!(
            decision(libc::SYS_clone3),
            libc::SECCOMP_RET_ERRNO | libc::ENOSYS as u32
        );
        assert_eq!(decision(libc::SYS_clone), libc::SECCOMP_RET_ALLOW);
    }

    #[test]
    fn successful_probe_allows_nondumpable_production_pre_exec() {
        if probe().is_err() {
            return;
        }
        let scratch = tempfile::tempdir().unwrap();
        let binary = File::open("/proc/self/exe").unwrap();
        let mut command = Command::new("/proc/self/exe");
        command.process_group(0);
        configure(&mut command, &binary, scratch.path()).unwrap();
        // SAFETY: after the production hook, query only the disposable
        // child's dumpable flag and exit without unwinding.
        unsafe {
            command.pre_exec(|| {
                let dumpable = libc::prctl(libc::PR_GET_DUMPABLE, 0, 0, 0, 0);
                libc::_exit(i32::from(dumpable != 0));
            });
        }
        assert!(command.as_std_mut().status().unwrap().success());
    }
}
