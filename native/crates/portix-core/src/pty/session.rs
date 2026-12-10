use std::env;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};

const READ_BUFFER_BYTES: usize = 16 * 1024;
const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;

fn normalize_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: if cols == 0 { DEFAULT_COLS } else { cols },
        rows: if rows == 0 { DEFAULT_ROWS } else { rows },
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// 一个运行中的本地终端 PTY 会话。
///
/// Windows ConPTY 只有在 `master` 被 drop（触发 ClosePseudoConsole）后，
/// 输出管道的 `reader.read()` 才会收到 EOF。因此拆出 `waiter_thread` 专门等
/// `child.wait()`：子进程一退出就写入退出码并释放 `writer`/`master`，
/// 让 `reader_thread` 排空最后缓冲再触发 `on_exit`，保证 `on_data` 绝不晚于 `on_exit`。
pub struct PtySession {
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    killer: Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
    closed: Arc<AtomicBool>,
    reader_thread: Mutex<Option<JoinHandle<()>>>,
}

impl PtySession {
    pub fn spawn<FData, FExit>(
        program: &str,
        args: &[String],
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
        mut on_data: FData,
        on_exit: FExit,
    ) -> Result<Self, String>
    where
        FData: FnMut(Vec<u8>) + Send + 'static,
        FExit: FnOnce(Option<u32>) + Send + 'static,
    {
        let trimmed_program = program.trim();
        if trimmed_program.is_empty() {
            return Err("未指定要启动的 Shell 程序".to_string());
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(normalize_size(cols, rows))
            .map_err(|err| format!("创建 PTY 失败：{err}"))?;

        let mut cmd = CommandBuilder::new(trimmed_program);
        for arg in args {
            cmd.arg(arg);
        }
        if let Some(dir) = cwd.map(str::trim).filter(|dir| !dir.is_empty()) {
            cmd.cwd(dir);
        }
        if env::var_os("TERM").is_none() {
            cmd.env("TERM", "xterm-256color");
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|err| format!("启动本地终端 {trimmed_program} 失败：{err}"))?;
        // 立即释放父进程侧 slave 句柄，否则子进程退出后 reader 不会收到 EOF。
        drop(pair.slave);

        let killer = child.clone_killer();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|err| format!("获取 PTY 读通道失败：{err}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|err| format!("获取 PTY 写通道失败：{err}"))?;

        let master = Arc::new(Mutex::new(Some(pair.master)));
        let writer = Arc::new(Mutex::new(Some(writer)));
        let closed = Arc::new(AtomicBool::new(false));
        let exit_code_slot: Arc<Mutex<Option<u32>>> = Arc::new(Mutex::new(None));

        let master_waiter = master.clone();
        let writer_waiter = writer.clone();
        let exit_slot_waiter = exit_code_slot.clone();
        let waiter_thread = thread::Builder::new()
            .name("portix-pty-wait".to_string())
            .spawn(move || {
                let code = child.wait().ok().map(|status| status.exit_code());
                if let Ok(mut slot) = exit_slot_waiter.lock() {
                    *slot = code;
                }
                if let Ok(mut guard) = writer_waiter.lock() {
                    guard.take();
                }
                if let Ok(mut guard) = master_waiter.lock() {
                    guard.take();
                }
            })
            .map_err(|err| format!("创建 PTY 等待线程失败：{err}"))?;

        let closed_reader = closed.clone();
        let reader_thread = thread::Builder::new()
            .name("portix-pty-read".to_string())
            .spawn(move || {
                let mut buf = vec![0u8; READ_BUFFER_BYTES];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if !closed_reader.load(Ordering::Acquire) {
                                on_data(buf[..n].to_vec());
                            }
                        }
                        Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                drop(reader);
                let _ = waiter_thread.join();
                let exit_code = exit_code_slot.lock().ok().and_then(|slot| *slot);
                on_exit(exit_code);
            })
            .map_err(|err| format!("创建 PTY 读线程失败：{err}"))?;

        Ok(Self {
            master,
            writer,
            killer: Mutex::new(Some(killer)),
            closed,
            reader_thread: Mutex::new(Some(reader_thread)),
        })
    }

    pub fn write(&self, data: &[u8]) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("PTY 会话已关闭".to_string());
        }
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| "PTY 写句柄已失效".to_string())?;
        let writer = guard.as_mut().ok_or_else(|| "PTY 会话已关闭".to_string())?;
        writer
            .write_all(data)
            .map_err(|err| format!("PTY 写入失败：{err}"))?;
        writer.flush().map_err(|err| format!("PTY 刷新失败：{err}"))
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("PTY 会话已关闭".to_string());
        }
        let guard = self
            .master
            .lock()
            .map_err(|_| "PTY 控制句柄已失效".to_string())?;
        let master = guard.as_ref().ok_or_else(|| "PTY 会话已关闭".to_string())?;
        master
            .resize(normalize_size(cols, rows))
            .map_err(|err| format!("调整 PTY 尺寸失败：{err}"))
    }

    pub fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut guard) = self.writer.lock() {
            guard.take();
        }
        if let Ok(mut guard) = self.killer.lock() {
            if let Some(mut killer) = guard.take() {
                let _ = killer.kill();
            }
        }
        if let Ok(mut guard) = self.master.lock() {
            guard.take();
        }
        if let Ok(mut guard) = self.reader_thread.lock() {
            if let Some(handle) = guard.take() {
                if handle.thread().id() != thread::current().id() {
                    let _ = handle.join();
                }
            }
        }
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        self.close();
    }
}
