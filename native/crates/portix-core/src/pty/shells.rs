use std::env;
#[cfg(not(windows))]
use std::path::Path;
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalShellInfo {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub path: String,
    pub args: Vec<String>,
}

#[cfg(windows)]
fn existing_file(path: PathBuf) -> Option<PathBuf> {
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

#[cfg(windows)]
fn find_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn push_shell(
    out: &mut Vec<LocalShellInfo>,
    id: &str,
    kind: &str,
    label: &str,
    path: PathBuf,
    args: &[&str],
) {
    out.push(LocalShellInfo {
        id: id.to_string(),
        kind: kind.to_string(),
        label: label.to_string(),
        path: path.to_string_lossy().into_owned(),
        args: args.iter().map(|arg| (*arg).to_string()).collect(),
    });
}

#[cfg(windows)]
pub fn list_shells() -> Vec<LocalShellInfo> {
    let mut shells = Vec::new();
    let system_root = env::var_os("SystemRoot")
        .or_else(|| env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let program_files = env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    let program_files_x86 = env::var_os("ProgramFiles(x86)").map(PathBuf::from);

    let pwsh = find_in_path("pwsh.exe")
        .or_else(|| existing_file(program_files.join(r"PowerShell\7\pwsh.exe")))
        .or_else(|| {
            program_files_x86
                .as_ref()
                .and_then(|dir| existing_file(dir.join(r"PowerShell\7\pwsh.exe")))
        });
    if let Some(path) = pwsh {
        push_shell(&mut shells, "pwsh", "pwsh", "PowerShell 7", path, &[]);
    }

    let powershell =
        existing_file(system_root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
            .or_else(|| find_in_path("powershell.exe"));
    if let Some(path) = powershell {
        push_shell(
            &mut shells,
            "powershell",
            "powershell",
            "Windows PowerShell",
            path,
            &[],
        );
    }

    let cmd = env::var_os("ComSpec")
        .map(PathBuf::from)
        .and_then(existing_file)
        .or_else(|| existing_file(system_root.join(r"System32\cmd.exe")))
        .or_else(|| find_in_path("cmd.exe"));
    if let Some(path) = cmd {
        push_shell(&mut shells, "cmd", "cmd", "Command Prompt", path, &[]);
    }

    let git_bash = existing_file(program_files.join(r"Git\bin\bash.exe"))
        .or_else(|| {
            program_files_x86
                .as_ref()
                .and_then(|dir| existing_file(dir.join(r"Git\bin\bash.exe")))
        })
        .or_else(|| {
            env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .and_then(|dir| existing_file(dir.join(r"Programs\Git\bin\bash.exe")))
        });
    if let Some(path) = git_bash {
        push_shell(
            &mut shells,
            "git-bash",
            "git-bash",
            "Git Bash",
            path,
            &["--login", "-i"],
        );
    }

    let wsl = existing_file(system_root.join(r"System32\wsl.exe"))
        .or_else(|| find_in_path("wsl.exe"));
    if let Some(path) = wsl {
        push_shell(&mut shells, "wsl", "wsl", "WSL", path, &[]);
    }

    shells
}

#[cfg(not(windows))]
fn unix_shell_meta(path: &Path) -> (String, String, String) {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("sh")
        .to_ascii_lowercase();
    match name.as_str() {
        "zsh" => ("zsh".to_string(), "zsh".to_string(), "Zsh".to_string()),
        "bash" => ("bash".to_string(), "bash".to_string(), "Bash".to_string()),
        "fish" => ("fish".to_string(), "fish".to_string(), "Fish".to_string()),
        "sh" => ("sh".to_string(), "sh".to_string(), "POSIX Shell".to_string()),
        _ => (name.clone(), name.clone(), name),
    }
}

#[cfg(not(windows))]
pub fn list_shells() -> Vec<LocalShellInfo> {
    let mut shells = Vec::new();
    let mut seen = Vec::<PathBuf>::new();
    let mut candidates = Vec::<PathBuf>::new();

    if let Some(env_shell) = env::var_os("SHELL") {
        let path = PathBuf::from(env_shell);
        if !path.as_os_str().is_empty() {
            candidates.push(path);
        }
    }
    candidates.push(PathBuf::from("/bin/zsh"));
    candidates.push(PathBuf::from("/bin/bash"));
    candidates.push(PathBuf::from("/bin/sh"));

    for candidate in candidates {
        if !candidate.is_file() {
            continue;
        }
        let canonical = candidate.canonicalize().unwrap_or_else(|_| candidate.clone());
        if seen.iter().any(|existing| existing == &canonical) {
            continue;
        }
        seen.push(canonical);
        let (id, kind, label) = unix_shell_meta(&candidate);
        push_shell(&mut shells, &id, &kind, &label, candidate, &[]);
    }

    shells
}
