use serialport::{DataBits, FlowControl, Parity, SerialPortType, StopBits};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SerialPortMeta {
    pub path: String,
    pub manufacturer: Option<String>,
    pub serial_number: Option<String>,
    pub pnp_id: Option<String>,
    pub location_id: Option<String>,
    pub product_id: Option<String>,
    pub vendor_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SerialConfig {
    pub path: String,
    pub baud_rate: u32,
    pub data_bits: u8,
    pub stop_bits: f64,
    pub parity: String,
    pub flow_control: String,
}

#[derive(Clone, Debug)]
pub enum SerialEvent {
    Data(Vec<u8>),
    Error(String),
    Closed,
}

pub(super) fn data_bits(value: u8) -> Result<DataBits, String> {
    match value {
        5 => Ok(DataBits::Five),
        6 => Ok(DataBits::Six),
        7 => Ok(DataBits::Seven),
        8 => Ok(DataBits::Eight),
        _ => Err(format!("不支持的数据位：{value}（仅支持 5/6/7/8）")),
    }
}

pub(super) fn stop_bits(value: f64) -> Result<StopBits, String> {
    if (value - 1.0).abs() < f64::EPSILON {
        Ok(StopBits::One)
    } else if (value - 2.0).abs() < f64::EPSILON {
        Ok(StopBits::Two)
    } else {
        Err(format!("不支持的停止位：{value}（Rust 串口核心仅支持 1/2）"))
    }
}

pub(super) fn parity(value: &str) -> Result<Parity, String> {
    match value.to_ascii_lowercase().as_str() {
        "" | "none" => Ok(Parity::None),
        "even" => Ok(Parity::Even),
        "odd" => Ok(Parity::Odd),
        other => Err(format!("不支持的校验位：{other}（仅支持 none/even/odd）")),
    }
}

pub(super) fn flow_control(value: &str) -> Result<FlowControl, String> {
    match value.to_ascii_lowercase().as_str() {
        "" | "none" => Ok(FlowControl::None),
        "hardware" => Ok(FlowControl::Hardware),
        "software" => Ok(FlowControl::Software),
        other => Err(format!(
            "不支持的流控：{other}（仅支持 none/hardware/software）"
        )),
    }
}

fn port_type_meta(info: &serialport::SerialPortInfo) -> SerialPortMeta {
    let mut meta = SerialPortMeta {
        path: info.port_name.clone(),
        ..SerialPortMeta::default()
    };
    if let SerialPortType::UsbPort(usb) = &info.port_type {
        meta.manufacturer = usb.manufacturer.clone();
        meta.serial_number = usb.serial_number.clone();
        meta.vendor_id = Some(format!("{:04X}", usb.vid));
        meta.product_id = Some(format!("{:04X}", usb.pid));
    }
    meta
}

/// 枚举当前可用串口。
///
/// 跨平台的 `serialport` 只给 USB VID/PID/序列号；Windows 再通过 SetupAPI
/// 补齐 PnP 实例 ID 与位置信息，保证已有连接配置里的 `usbPnpId` 能继续命中。
pub fn list_ports() -> Result<Vec<SerialPortMeta>, String> {
    let ports = serialport::available_ports().map_err(|err| {
        format!(
            "枚举串口失败：{}。请检查串口驱动是否正常。",
            err.description
        )
    })?;
    let mut out: Vec<SerialPortMeta> = ports.iter().map(port_type_meta).collect();

    #[cfg(windows)]
    {
        let windows = super::windows_meta::windows_port_meta();
        for port in &mut out {
            if let Some(meta) = windows.get(&port.path) {
                if port.manufacturer.is_none() {
                    port.manufacturer = meta.manufacturer.clone();
                }
                if port.serial_number.is_none() {
                    port.serial_number = meta.serial_number.clone();
                }
                port.pnp_id = meta.pnp_id.clone();
                port.location_id = meta.location_id.clone();
            }
        }
    }

    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

pub fn ports_fingerprint(ports: &[SerialPortMeta]) -> String {
    let mut parts: Vec<String> = ports
        .iter()
        .map(|port| {
            format!(
                "{}\u{0}{}\u{0}{}",
                port.path,
                port.serial_number.as_deref().unwrap_or(""),
                port.pnp_id.as_deref().unwrap_or("")
            )
        })
        .collect();
    parts.sort();
    parts.join("\u{1}")
}
