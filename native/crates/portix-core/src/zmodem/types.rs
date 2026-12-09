#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ZmodemRole {
    Receive,
    Send,
}

impl ZmodemRole {
    pub fn as_str(self) -> &'static str {
        match self {
            ZmodemRole::Receive => "receive",
            ZmodemRole::Send => "send",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ZmodemFileInfo {
    /// 已解码的文件名。ZMODEM 线上是原始字节，UTF-8 失败时按 GB18030 解码。
    pub name: String,
    pub size: Option<u32>,
    pub modified: Option<u32>,
    pub mode: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct ZmodemFileChunk {
    pub offset: u32,
    pub data: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub struct ZmodemReadRequest {
    pub offset: u32,
    pub max_len: usize,
}

#[derive(Clone, Debug)]
pub enum ZmodemEvent {
    Offer(ZmodemFileInfo),
    FileCompleted,
    SessionCompleted,
    Aborted,
    Error(String),
}

#[derive(Default)]
pub struct ZmodemFeedResult {
    pub passthrough: Vec<u8>,
    pub to_server: Vec<u8>,
    pub file_writes: Vec<ZmodemFileChunk>,
    pub events: Vec<ZmodemEvent>,
    pub read_request: Option<ZmodemReadRequest>,
    pub direction: Option<ZmodemRole>,
    pub done: bool,
    pub error: Option<String>,
}
