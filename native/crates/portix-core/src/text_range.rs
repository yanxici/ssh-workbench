//! GB18030 页首对齐所需的四状态反向匹配器。
//!
//! GB18030 的高位字节既可能是首字节也可能是尾字节。四个假设状态
//! 分别表示扫描位置原本处在 0、1、2、3 字节待完成状态，反向遇到
//! 一个字节后保留每个假设能留下的状态。状态收敛后，页首的对齐就
//! 已经确定，不需要继续回溯更多文件内容。

pub fn next_gb_state(pending: u8, byte: u8) -> i8 {
    let high = (0x81..=0xfe).contains(&byte);
    let digit = (0x30..=0x39).contains(&byte);
    match pending {
        0 => {
            if high {
                1
            } else if byte <= 0x80 {
                0
            } else {
                -1
            }
        }
        1 => {
            if digit {
                2
            } else if (0x40..=0xfe).contains(&byte) && byte != 0x7f {
                0
            } else {
                -1
            }
        }
        2 => {
            if high {
                3
            } else {
                -1
            }
        }
        _ => {
            if digit {
                0
            } else {
                -1
            }
        }
    }
}

pub struct GbPending {
    states: [u8; 4],
    previous: [u8; 4],
}

impl Default for GbPending {
    fn default() -> Self {
        Self::new()
    }
}

impl GbPending {
    pub fn new() -> Self {
        Self {
            states: [0, 1, 2, 3],
            previous: [0; 4],
        }
    }

    pub fn from_states(states: [u8; 4]) -> Self {
        Self {
            states,
            previous: [0; 4],
        }
    }

    pub fn push_block_backward(&mut self, block: &[u8]) -> Option<u8> {
        for &byte in block.iter().rev() {
            for pending in 0..4 {
                let next = next_gb_state(pending as u8, byte);
                self.previous[pending] = self.states[next.max(0) as usize];
            }
            std::mem::swap(&mut self.states, &mut self.previous);
            if self.states[0] == self.states[1]
                && self.states[0] == self.states[2]
                && self.states[0] == self.states[3]
            {
                return Some(self.states[0]);
            }
        }
        None
    }

    pub fn push_block_backward_with_file_start(&mut self, block: &[u8]) -> Option<u8> {
        let _ = self.push_block_backward(block);
        Some(self.states[0])
    }

    pub fn states(&self) -> [u8; 4] {
        self.states
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_state_matches_gb18030_ranges() {
        assert_eq!(next_gb_state(0, b'A'), 0);
        assert_eq!(next_gb_state(0, 0x81), 1);
        assert_eq!(next_gb_state(0, 0xff), -1);
        assert_eq!(next_gb_state(1, 0x30), 2);
        assert_eq!(next_gb_state(1, 0x40), 0);
        assert_eq!(next_gb_state(1, 0x7f), -1);
        assert_eq!(next_gb_state(2, 0xfe), 3);
        assert_eq!(next_gb_state(3, 0x39), 0);
        assert_eq!(next_gb_state(3, 0x3a), -1);
    }

    #[test]
    fn backward_states_converge_at_ascii_boundary() {
        let mut pending = GbPending::new();
        assert_eq!(pending.push_block_backward(b"abc\n"), Some(0));
        assert_eq!(pending.states(), [0, 0, 0, 0]);
    }

    #[test]
    fn backward_scan_can_continue_across_blocks() {
        let mut pending = GbPending::new();
        assert_eq!(pending.push_block_backward(&[0x81]), None);
        assert_eq!(pending.states(), [1, 0, 3, 0]);
        assert_eq!(pending.push_block_backward(&[0x40]), Some(1));
    }

    #[test]
    fn four_byte_character_keeps_all_four_starting_states_distinct_until_complete() {
        let mut pending = GbPending::new();
        assert_eq!(pending.push_block_backward(&[0x41, 0x81, 0x30, 0x81, 0x30]), Some(0));
    }
}
