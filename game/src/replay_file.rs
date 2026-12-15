//! Reads a StarCraft: Remastered replay file (`seRS` format) without BW's help, for code that needs
//! a replay's header and recorded commands while BW has no replay loaded.
//!
//! The file is a sequence of sections. A section is a `u32` checksum, a `u32` chunk count and that
//! many chunks, each a `u32` length and its bytes. A chunk holds up to `CHUNK_SIZE` bytes of the
//! section's data, zlib-compressed unless compressing it didn't make it shorter, in which case it
//! is stored as is. The reader is told how long each section's data is:
//!
//! - the replay id, 4 bytes, `seRS`
//! - a raw `u32`: the file offset of the first named section
//! - the header, `bw::ReplayHeader`
//! - a 4-byte section holding the command data's length, then the command data
//! - a 4-byte section holding the map data's length, then the map data
//! - the players' names, `PLAYER_NAMES_LENGTH` bytes
//! - named sections to the end of the file, each a `u32` id, a `u32` length and that many bytes.
//!   Most hold a section as described above; ShieldBattery's own (`replay::SECTION_ID`) holds its
//!   data uncompressed. `CCLR` holds the players' colors, `bw::RgbColors` as the game showed them.
//!
//! Replays from before 1.18 use another format and are refused.

use std::io::Read;

use byteorder::{ByteOrder, LittleEndian};
use quick_error::quick_error;

use crate::bw;

const REPLAY_ID: &[u8; 4] = b"seRS";
const CHUNK_SIZE: usize = 0x2000;
const HEADER_LENGTH: usize = std::mem::size_of::<bw::ReplayHeader>();
const PLAYER_NAMES_LENGTH: usize = 0x300;
const COLORS_SECTION_ID: u32 = u32::from_le_bytes(*b"CCLR");
const COLORS_LENGTH: usize = std::mem::size_of::<bw::RgbColors>();
/// Larger than any real replay's command or map data, so that a damaged length can't make the
/// reader allocate without bound.
const MAX_SECTION_LENGTH: usize = 64 * 1024 * 1024;

quick_error! {
    #[derive(Debug)]
    pub enum ReplayFileError {
        Truncated(what: &'static str) {
            display("Replay ends inside its {}", what)
        }
        NotSeRS {
            display("Not a StarCraft: Remastered replay (replay id isn't seRS)")
        }
        TooLong(what: &'static str, length: usize) {
            display("Replay's {} claims to be {} bytes", what, length)
        }
        Decompress(what: &'static str, error: std::io::Error) {
            display("Replay's {} could not be decompressed: {}", what, error)
        }
        WrongLength(what: &'static str, expected: usize, actual: usize) {
            display("Replay's {} holds {} bytes, expected {}", what, actual, expected)
        }
    }
}

pub struct ReplayFile {
    /// The header's bytes, as `bw::ReplayHeader` lays them out.
    header: Vec<u8>,
    /// The command data, in the format `ReplayData` holds it during playback.
    pub commands: Vec<u8>,
    /// The ShieldBattery section's bytes, if the replay is of a ShieldBattery game.
    pub shieldbattery: Option<Vec<u8>>,
    /// The players' colors as the game showed them, if the replay recorded them.
    pub colors: Option<bw::RgbColors>,
}

impl ReplayFile {
    pub fn header(&self) -> bw::ReplayHeader {
        // SAFETY: `header` holds exactly `HEADER_LENGTH` bytes (checked when read), and
        // `ReplayHeader` is a packed struct of plain integers and arrays, valid for any bytes.
        unsafe { std::ptr::read_unaligned(self.header.as_ptr() as *const bw::ReplayHeader) }
    }

    /// The header's player table, copied out of the packed header.
    pub fn players(&self) -> [bw::Player; 0xc] {
        self.header().players
    }

    /// The seed the game was initialized with, which the lobby init command in the header holds.
    pub fn seed(&self) -> u32 {
        let save_data_command = self.header().save_data_command;
        LittleEndian::read_u32(&save_data_command[1..5])
    }
}

pub fn read(file: &[u8]) -> Result<ReplayFile, ReplayFileError> {
    let mut reader = Reader { data: file };
    let replay_id = reader.section("replay id", REPLAY_ID.len())?;
    if replay_id != REPLAY_ID {
        return Err(ReplayFileError::NotSeRS);
    }
    let _named_sections_offset = reader.u32("named section offset")?;
    let header = reader.section("header", HEADER_LENGTH)?;
    let commands = reader.length_and_section("commands")?;
    let _map = reader.length_and_section("map")?;
    let _player_names = reader.section("player names", PLAYER_NAMES_LENGTH)?;
    // Walking every named section checks that the file ends where its last one does.
    let mut shieldbattery = None;
    let mut colors = None;
    while !reader.data.is_empty() {
        let id = reader.u32("named section id")?;
        let length = reader.u32("named section length")? as usize;
        let data = reader.bytes("named section", length)?;
        if id == crate::replay::SECTION_ID {
            shieldbattery = Some(data.to_vec());
        } else if id == COLORS_SECTION_ID {
            let bytes = Reader { data }.section("colors", COLORS_LENGTH)?;
            let mut out: bw::RgbColors = [[0.0; 4]; 12];
            for (value, bytes) in out.iter_mut().flatten().zip(bytes.as_chunks::<4>().0) {
                *value = f32::from_le_bytes(*bytes);
            }
            colors = Some(out);
        }
    }
    Ok(ReplayFile {
        header,
        commands,
        shieldbattery,
        colors,
    })
}

struct Reader<'a> {
    data: &'a [u8],
}

impl<'a> Reader<'a> {
    fn bytes(&mut self, what: &'static str, length: usize) -> Result<&'a [u8], ReplayFileError> {
        if self.data.len() < length {
            return Err(ReplayFileError::Truncated(what));
        }
        let (bytes, rest) = self.data.split_at(length);
        self.data = rest;
        Ok(bytes)
    }

    fn u32(&mut self, what: &'static str) -> Result<u32, ReplayFileError> {
        Ok(LittleEndian::read_u32(self.bytes(what, 4)?))
    }

    /// Reads a section holding `length` bytes of data.
    fn section(&mut self, what: &'static str, length: usize) -> Result<Vec<u8>, ReplayFileError> {
        if length > MAX_SECTION_LENGTH {
            return Err(ReplayFileError::TooLong(what, length));
        }
        let _checksum = self.u32(what)?;
        let chunk_count = self.u32(what)?;
        let mut out = Vec::with_capacity(length);
        for _ in 0..chunk_count {
            let chunk_length = self.u32(what)? as usize;
            let chunk = self.bytes(what, chunk_length)?;
            let expected = CHUNK_SIZE.min(length.saturating_sub(out.len()));
            if chunk_length < expected {
                let start = out.len();
                flate2::read::ZlibDecoder::new(chunk)
                    .take(expected as u64)
                    .read_to_end(&mut out)
                    .map_err(|e| ReplayFileError::Decompress(what, e))?;
                if out.len() - start != expected {
                    return Err(ReplayFileError::WrongLength(
                        what,
                        expected,
                        out.len() - start,
                    ));
                }
            } else {
                out.extend_from_slice(chunk);
            }
        }
        if out.len() != length {
            return Err(ReplayFileError::WrongLength(what, length, out.len()));
        }
        Ok(out)
    }

    /// Reads a 4-byte section holding a length, then a section with that much data.
    fn length_and_section(&mut self, what: &'static str) -> Result<Vec<u8>, ReplayFileError> {
        let length = LittleEndian::read_u32(&self.section(what, 4)?) as usize;
        self.section(what, length)
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use byteorder::WriteBytesExt;

    use super::*;

    fn write_section(out: &mut Vec<u8>, data: &[u8]) {
        let chunks = data.chunks(CHUNK_SIZE).collect::<Vec<_>>();
        out.write_u32::<LittleEndian>(0).unwrap();
        out.write_u32::<LittleEndian>(chunks.len() as u32).unwrap();
        for chunk in chunks {
            let mut encoder =
                flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
            encoder.write_all(chunk).unwrap();
            let compressed = encoder.finish().unwrap();
            let stored = if compressed.len() < chunk.len() {
                compressed
            } else {
                chunk.to_vec()
            };
            out.write_u32::<LittleEndian>(stored.len() as u32).unwrap();
            out.extend_from_slice(&stored);
        }
    }

    fn write_length_and_section(out: &mut Vec<u8>, data: &[u8]) {
        write_section(out, &(data.len() as u32).to_le_bytes());
        write_section(out, data);
    }

    fn replay(header: &[u8], commands: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        write_section(&mut out, REPLAY_ID);
        out.write_u32::<LittleEndian>(0).unwrap();
        write_section(&mut out, header);
        write_length_and_section(&mut out, commands);
        write_length_and_section(&mut out, &[0x55; 0x5000]);
        write_section(&mut out, &[0; PLAYER_NAMES_LENGTH]);
        out.extend_from_slice(&crate::replay::SECTION_ID.to_le_bytes());
        out.write_u32::<LittleEndian>(3).unwrap();
        out.extend_from_slice(&[1, 2, 3]);
        out
    }

    #[test]
    fn reads_header_and_commands() {
        let mut header = vec![0u8; HEADER_LENGTH];
        // save_data_command starts at offset 7; its bytes 1..5 are the seed.
        header[8..12].copy_from_slice(&0x1234_5678u32.to_le_bytes());
        // Long enough to span several chunks, and incompressible enough that some are stored raw.
        let commands = (0..0x5123u32)
            .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
            .collect::<Vec<_>>();
        let file = read(&replay(&header, &commands)).unwrap();
        assert_eq!(file.seed(), 0x1234_5678);
        assert_eq!(file.commands, commands);
    }

    #[test]
    fn reads_colors() {
        let mut file = replay(&[0; HEADER_LENGTH], &[0; 0x10]);
        let colors: bw::RgbColors = std::array::from_fn(|i| [i as f32 / 12.0, 0.25, 0.5, 1.0]);
        let bytes = colors
            .iter()
            .flatten()
            .flat_map(|x| x.to_le_bytes())
            .collect::<Vec<_>>();
        let mut section = Vec::new();
        write_section(&mut section, &bytes);
        file.extend_from_slice(&COLORS_SECTION_ID.to_le_bytes());
        file.write_u32::<LittleEndian>(section.len() as u32)
            .unwrap();
        file.extend_from_slice(&section);
        let file = read(&file).unwrap();
        assert_eq!(file.colors, Some(colors));
        assert_eq!(file.shieldbattery.as_deref(), Some(&[1, 2, 3][..]));
    }

    #[test]
    fn refuses_other_formats() {
        let mut out = Vec::new();
        write_section(&mut out, b"reRS");
        assert!(matches!(read(&out), Err(ReplayFileError::NotSeRS)));
    }

    #[test]
    fn refuses_truncated_files() {
        let file = replay(&[0; HEADER_LENGTH], &[0; 0x100]);
        assert!(read(&file[..file.len() - 1]).is_err());
    }
}
