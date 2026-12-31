//! Zero-copy reader for MHMI v1. The service compiles a saved canvas into definite-length
//! CBOR arrays. Labels, IDs and URIs borrow the image. Only the host resolves URIs to tag IDs.
use crate::Runtime;
use minicbor::{decode::Error, Decoder};

pub const VERSION: u16 = 1;
pub const MAX_BYTES: usize = 256 * 1024;
pub const MAX_ELEMENTS: usize = 256;
pub const MAX_FIELDS: usize = 128;
pub const MAX_STRING: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    Text = 0,
    IoField = 1,
    SummaryCard = 2,
    PidSymbol = 3,
}

#[derive(Debug, Clone, Copy)]
pub struct Field<'a> {
    pub key: &'a str,
    pub member: &'a str,
    pub unit: &'a str,
    /// An empty URI means NOT BOUND and occupies no widget slot.
    pub uri: &'a str,
}

#[derive(Debug, Clone, Copy)]
pub struct Element<'a> {
    pub id: &'a str,
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    pub kind: Kind,
    /// Fixed text, I/O field label or the name of the resolved instance.
    pub caption: &'a str,
    pub instance: &'a str,
    pub version: u32,
    fields: &'a [u8],
}

#[derive(Debug)]
pub struct Screen<'a> {
    pub project: &'a str,
    pub id: &'a str,
    pub name: &'a str,
    pub released: bool,
    pub is_root: bool,
    pub width: u16,
    pub height: u16,
    pub checksum: u32,
    elements: &'a [u8],
}

fn array(d: &mut Decoder<'_>, n: u64) -> Result<(), Error> {
    if d.array()? != Some(n) {
        return Err(Error::message("unexpected record length"));
    }
    Ok(())
}

fn text<'a>(d: &mut Decoder<'a>) -> Result<&'a str, Error> {
    let s = d.str()?;
    if s.len() > MAX_STRING || s.contains('\0') {
        return Err(Error::message("invalid screen string"));
    }
    Ok(s)
}

fn identifier<'a>(d: &mut Decoder<'a>) -> Result<&'a str, Error> {
    let id = text(d)?;
    if id.trim().is_empty() || id.chars().any(char::is_control) {
        return Err(Error::message("invalid screen identifier"));
    }
    Ok(id)
}

fn field<'a>(d: &mut Decoder<'a>) -> Result<Field<'a>, Error> {
    array(d, 4)?;
    let field = Field {
        key: text(d)?,
        member: text(d)?,
        unit: text(d)?,
        uri: text(d)?,
    };
    if field
        .uri
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(Error::message("invalid tag URI"));
    }
    Ok(field)
}

fn element<'a>(d: &mut Decoder<'a>) -> Result<(Element<'a>, usize), Error> {
    array(d, 10)?;
    let id = identifier(d)?;
    let (x, y, width, height) = (d.u16()?, d.u16()?, d.u16()?, d.u16()?);
    let kind = match d.u8()? {
        0 => Kind::Text,
        1 => Kind::IoField,
        2 => Kind::SummaryCard,
        3 => Kind::PidSymbol,
        _ => return Err(Error::message("unsupported screen element")),
    };
    let caption = text(d)?;
    let instance = text(d)?;
    let version = d.u32()?;
    let Some(count) = d.array()?.filter(|&n| n <= MAX_FIELDS as u64) else {
        return Err(Error::message("invalid field count"));
    };
    let faceplate = matches!(kind, Kind::SummaryCard | Kind::PidSymbol);
    if (faceplate && (version == 0 || instance.trim().is_empty()))
        || (!faceplate && (version != 0 || !instance.is_empty()))
        || (kind == Kind::Text && count != 0)
        || (kind == Kind::IoField && count != 1)
    {
        return Err(Error::message(
            "invalid element fields or faceplate identity",
        ));
    }
    let start = d.position();
    for _ in 0..count {
        let f = field(d)?;
        if (faceplate && (f.key.trim().is_empty() || f.member.trim().is_empty()))
            || (!faceplate && (!f.key.is_empty() || !f.member.is_empty()))
        {
            return Err(Error::message("invalid field identity"));
        }
    }
    let fields = &d.input()[start..d.position()];
    Ok((
        Element {
            id,
            x,
            y,
            width,
            height,
            kind,
            caption,
            instance,
            version,
            fields,
        },
        count as usize,
    ))
}

impl<'a> Element<'a> {
    pub fn fields(&self) -> impl Iterator<Item = Field<'a>> {
        let mut d = Decoder::new(self.fields);
        // The entire record was validated before this immutable slice was exposed.
        core::iter::from_fn(move || field(&mut d).ok())
    }
}

impl<'a> Screen<'a> {
    pub fn decode(bytes: &'a [u8]) -> Result<Self, Error> {
        if bytes.len() > MAX_BYTES {
            return Err(Error::message("screen exceeds 256 KiB"));
        }
        let mut outer = Decoder::new(bytes);
        array(&mut outer, 4)?;
        if outer.str()? != "MHMI" || outer.u16()? != VERSION {
            return Err(Error::message("unsupported MHMI format"));
        }
        let payload = outer.bytes()?;
        let checksum = outer.u32()?;
        if outer.position() != bytes.len() || checksum != crc32fast::hash(payload) {
            return Err(Error::message("bad screen checksum or trailing bytes"));
        }
        let mut d = Decoder::new(payload);
        array(&mut d, 8)?;
        let project = identifier(&mut d)?;
        let id = identifier(&mut d)?;
        let name = text(&mut d)?;
        let released = d.bool()?;
        let is_root = d.bool()?;
        let width = d.u16()?;
        let height = d.u16()?;
        if name.trim().is_empty() || width == 0 || height == 0 {
            return Err(Error::message("invalid screen name or size"));
        }
        let count = d
            .array()?
            .filter(|&n| n <= MAX_ELEMENTS as u64)
            .ok_or_else(|| Error::message("invalid element count"))?;
        let elements = &payload[d.position()..];
        let mut ids = [""; MAX_ELEMENTS];
        let mut fields = 0;
        for index in 0..count as usize {
            let (item, n) = element(&mut d)?;
            if ids[..index].contains(&item.id) {
                return Err(Error::message("duplicate element id"));
            }
            ids[index] = item.id;
            if item.width == 0
                || item.height == 0
                || item
                    .x
                    .checked_add(item.width)
                    .is_none_or(|right| right > width)
                || item
                    .y
                    .checked_add(item.height)
                    .is_none_or(|bottom| bottom > height)
            {
                return Err(Error::message("element outside canvas"));
            }
            fields += n;
            if fields > MAX_FIELDS {
                return Err(Error::message("too many fields"));
            }
        }
        if d.position() != payload.len() {
            return Err(Error::message("trailing screen data"));
        }
        Ok(Self {
            project,
            id,
            name,
            released,
            is_root,
            width,
            height,
            checksum,
            elements,
        })
    }

    pub fn elements(&self) -> impl Iterator<Item = Element<'a>> {
        let mut d = Decoder::new(self.elements);
        core::iter::from_fn(move || element(&mut d).ok().map(|(item, _)| item))
    }

    /// Build a read-only image in drawing order. A missing URI or insufficient capacity
    /// returns an error without exposing a partial runtime. No file can grant write access.
    pub fn load<const N: usize>(
        &self,
        mut resolve: impl FnMut(&str) -> Option<u32>,
    ) -> Result<Runtime<N>, LoadError<'a>> {
        let mut runtime = Runtime::new();
        let fields = self
            .elements()
            .flat_map(|item| item.fields())
            .filter(|f| !f.uri.is_empty());
        for (index, f) in fields.enumerate() {
            let tag = resolve(f.uri).ok_or(LoadError::Unresolved(f.uri))?;
            if !runtime.bind(index, tag, false) {
                return Err(LoadError::Capacity);
            }
        }
        Ok(runtime)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum LoadError<'a> {
    Unresolved(&'a str),
    Capacity,
}
