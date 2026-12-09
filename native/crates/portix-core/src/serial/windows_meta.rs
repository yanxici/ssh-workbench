use std::collections::HashMap;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
    SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW,
    SetupDiGetDeviceInstanceIdW, SetupDiGetDeviceRegistryPropertyW, DIGCF_PRESENT,
    GUID_DEVCLASS_PORTS, HDEVINFO, SPDRP_FRIENDLYNAME, SPDRP_LOCATION_INFORMATION, SPDRP_MFG,
    SP_DEVINFO_DATA,
};

use super::types::SerialPortMeta;

pub(super) fn windows_port_meta() -> HashMap<String, SerialPortMeta> {
    let mut out = HashMap::new();
    let set = unsafe {
        SetupDiGetClassDevsW(
            &GUID_DEVCLASS_PORTS,
            null(),
            null_mut(),
            DIGCF_PRESENT,
        )
    };
    if set == -1isize {
        return out;
    }

    let mut index = 0u32;
    loop {
        let mut info = SP_DEVINFO_DATA {
            cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        let ok = unsafe { SetupDiEnumDeviceInfo(set, index, &mut info) };
        if ok == 0 {
            break;
        }
        index += 1;

        let friendly = registry_string(set, &info, SPDRP_FRIENDLYNAME);
        let Some(path) = friendly.as_deref().and_then(extract_com_port) else {
            continue;
        };
        out.insert(
            path,
            SerialPortMeta {
                path: String::new(),
                manufacturer: registry_string(set, &info, SPDRP_MFG),
                serial_number: instance_id(set, &info)
                    .as_deref()
                    .and_then(usb_serial_from_instance),
                pnp_id: instance_id(set, &info),
                location_id: registry_string(set, &info, SPDRP_LOCATION_INFORMATION),
                product_id: None,
                vendor_id: None,
            },
        );
    }
    unsafe {
        SetupDiDestroyDeviceInfoList(set);
    }
    out
}

fn extract_com_port(name: &str) -> Option<String> {
    let start = name.rfind("(COM")?;
    let rest = &name[start + 1..];
    let end = rest.find(')')?;
    Some(rest[..end].to_string())
}

fn usb_serial_from_instance(instance: &str) -> Option<String> {
    let upper = instance.to_ascii_uppercase();
    if !upper.starts_with("USB\\") {
        return None;
    }
    instance.rsplit('\\').next().map(str::to_string)
}

fn registry_string(
    set: HDEVINFO,
    info: &SP_DEVINFO_DATA,
    property: u32,
) -> Option<String> {
    let mut buf = [0u8; 2048];
    let mut kind = 0u32;
    let mut needed = 0u32;
    let ok = unsafe {
        SetupDiGetDeviceRegistryPropertyW(
            set,
            info,
            property,
            &mut kind,
            buf.as_mut_ptr(),
            buf.len() as u32,
            &mut needed,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(utf16_lossy(&buf, needed as usize))
}

fn instance_id(set: HDEVINFO, info: &SP_DEVINFO_DATA) -> Option<String> {
    let mut buf = [0u16; 1024];
    let mut needed = 0u32;
    let ok = unsafe {
        SetupDiGetDeviceInstanceIdW(
            set,
            info,
            buf.as_mut_ptr(),
            buf.len() as u32,
            &mut needed,
        )
    };
    if ok == 0 || needed == 0 {
        return None;
    }
    let len = (needed as usize).min(buf.len());
    let units: Vec<u16> = buf[..len]
        .iter()
        .copied()
        .take_while(|unit| *unit != 0)
        .collect();
    Some(String::from_utf16_lossy(&units))
}

fn utf16_lossy(buf: &[u8], needed: usize) -> String {
    let len = needed.min(buf.len());
    let (pairs, _) = buf[..len].as_chunks::<2>();
    let units: Vec<u16> = pairs
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .take_while(|unit| *unit != 0)
        .collect();
    String::from_utf16_lossy(&units)
}
