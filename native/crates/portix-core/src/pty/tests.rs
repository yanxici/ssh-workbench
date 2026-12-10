use super::{list_shells, PtySession};

#[test]
fn list_shells_finds_at_least_one_shell() {
    let shells = list_shells();
    assert!(!shells.is_empty(), "应至少探测到一个可用的本地 Shell");
    for shell in &shells {
        assert!(!shell.id.is_empty());
        assert!(!shell.kind.is_empty());
        assert!(!shell.label.is_empty());
        assert!(!shell.path.is_empty());
    }
}

#[test]
fn spawn_rejects_empty_program() {
    let result = PtySession::spawn("   ", &[], None, 80, 24, |_| {}, |_| {});
    assert!(result.is_err());
}
