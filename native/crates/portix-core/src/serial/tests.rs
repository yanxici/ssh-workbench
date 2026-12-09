use super::types::{data_bits, flow_control, parity, stop_bits};
use super::*;

fn meta(path: &str, serial: Option<&str>, pnp: Option<&str>) -> SerialPortMeta {
    SerialPortMeta {
        path: path.to_string(),
        serial_number: serial.map(str::to_string),
        pnp_id: pnp.map(str::to_string),
        ..SerialPortMeta::default()
    }
}

#[test]
fn fingerprint_ignores_order_but_detects_device_swap() {
    let a = meta("COM3", Some("SN-A"), Some("PNP-A"));
    let b = meta("COM4", Some("SN-B"), Some("PNP-B"));
    assert_eq!(
        ports_fingerprint(&[a.clone(), b.clone()]),
        ports_fingerprint(&[b, a.clone()])
    );
    let replaced = meta("COM3", Some("SN-OTHER"), Some("PNP-A"));
    assert_ne!(
        ports_fingerprint(&[a]),
        ports_fingerprint(&[replaced])
    );
}

#[test]
fn rejects_unknown_serial_parameters() {
    assert!(data_bits(4).is_err());
    assert!(stop_bits(1.5).is_err());
    assert!(parity("mark").is_err());
    assert!(flow_control("rts").is_err());
}

#[test]
fn empty_path_is_rejected_before_touching_driver() {
    let err = NativeSerialPort::open(
        SerialConfig {
            path: "  ".to_string(),
            baud_rate: 115200,
            data_bits: 8,
            stop_bits: 1.0,
            parity: "none".to_string(),
            flow_control: "none".to_string(),
        },
        |_| {},
    )
    .err()
    .expect("empty path must fail");
    assert!(err.contains("未选择串口"));
}
