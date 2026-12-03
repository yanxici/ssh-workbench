fn main() {
    /*
     * Windows 上 napi-sys 通过 libloading 从宿主进程解析 Node-API 符号，
     * 并不需要 libnode.dll。napi-build 只在 target_env=gnu 时强制链接
     * libnode，这会把 gnullvm / MinGW 工具链卡在「必须装 Node 发行包」上；
     * 这里跳过该链接步骤，保持与 MSVC 构建相同的动态符号解析路径。
     */
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
    {
        return;
    }
    napi_build::setup();
}
