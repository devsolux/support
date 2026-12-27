//! Finds the notes of one release in CHANGELOG.md. This runs in the build script and in tests, never in the app.
use super::notes::{Block, Inline, ReleaseNotes};
use pulldown_cmark::{Event, Parser, Tag};

/// The notes below the only `## [version] - date` heading of this version. Another release is never a substitute, so
/// a missing, repeated, malformed, or empty entry gives none.
pub fn release(changelog: &str, version: &str) -> Option<ReleaseNotes> {
    let mut found: Option<(String, Vec<Block>)> = None;
    let mut inside = false;
    // A heading inside a quotation or a list is part of that block, so it starts and ends nothing here.
    for block in blocks(&mut Parser::new(changelog)) {
        if let Block::Heading {
            level: level @ ..=2,
            content,
        } = &block
        {
            let title = plain(content);
            let (name, rest) = title.trim().split_once(' ').unwrap_or((title.trim(), ""));
            // With a link definition the name is a link, and its text has no brackets.
            let name = name
                .strip_prefix('[')
                .and_then(|name| name.strip_suffix(']'))
                .unwrap_or(name);
            inside = *level == 2 && name == version;
            if inside && found.replace((rest.trim().to_owned(), vec![])).is_some() {
                return None;
            }
        } else if inside && let Some((_, notes)) = &mut found {
            notes.push(block);
        }
    }
    let (rest, blocks) = found.filter(|(_, notes)| notes.iter().any(says_something))?;
    let date = match rest.strip_prefix("- ").map(str::trim) {
        Some(date) if is_date(date) => Some(date.to_owned()),
        None if rest.is_empty() => None,
        _ => return None,
    };
    Some(ReleaseNotes {
        version: version.to_owned(),
        date,
        blocks,
    })
}

/// Reads up to the end of the element that contains these blocks.
fn blocks<'a>(events: &mut impl Iterator<Item = Event<'a>>) -> Vec<Block> {
    let mut found = vec![];
    // An item of a tight list contains text without a paragraph around it.
    let mut loose = vec![];
    while let Some(event) = events.next() {
        let block = match event {
            Event::End(_) => break,
            Event::Rule => Block::Rule,
            Event::Start(Tag::Paragraph) => Block::Paragraph {
                content: inlines(events),
            },
            Event::Start(Tag::Heading { level, .. }) => Block::Heading {
                level: level as u8,
                content: inlines(events),
            },
            Event::Start(Tag::BlockQuote(_)) => Block::Quote {
                blocks: blocks(events),
            },
            Event::Start(Tag::CodeBlock(_)) => Block::Code {
                text: plain(&inlines(events)).trim_end().to_owned(),
            },
            Event::Start(Tag::List(start)) => {
                let mut items = vec![];
                while let Some(Event::Start(_)) = events.next() {
                    items.push(blocks(events));
                }
                Block::List { start, items }
            }
            // HTML, such as a marker of a release tool, is left out.
            Event::Start(Tag::HtmlBlock) => {
                inlines(events);
                continue;
            }
            event => {
                inline(event, events, &mut loose);
                continue;
            }
        };
        paragraph(&mut loose, &mut found);
        found.push(block);
    }
    paragraph(&mut loose, &mut found);
    found
}

fn paragraph(loose: &mut Vec<Inline>, blocks: &mut Vec<Block>) {
    if !loose.is_empty() {
        blocks.push(Block::Paragraph {
            content: std::mem::take(loose),
        });
    }
}

/// Reads up to the end of the element that contains this text.
fn inlines<'a>(events: &mut impl Iterator<Item = Event<'a>>) -> Vec<Inline> {
    let mut found = vec![];
    while let Some(event) = events.next() {
        if let Event::End(_) = event {
            break;
        }
        inline(event, events, &mut found);
    }
    found
}

fn inline<'a>(
    event: Event<'a>,
    events: &mut impl Iterator<Item = Event<'a>>,
    found: &mut Vec<Inline>,
) {
    match event {
        Event::Text(text) => push(Inline::Text { text: text.into() }, found),
        Event::SoftBreak => push(Inline::Text { text: " ".into() }, found),
        Event::HardBreak => push(Inline::Break, found),
        Event::Code(text) => push(Inline::Code { text: text.into() }, found),
        Event::Start(Tag::Strong) => push(
            Inline::Strong {
                content: inlines(events),
            },
            found,
        ),
        Event::Start(Tag::Emphasis) => push(
            Inline::Emphasis {
                content: inlines(events),
            },
            found,
        ),
        // Of a link and an image only the text stays.
        Event::Start(_) => inlines(events)
            .into_iter()
            .for_each(|item| push(item, found)),
        _ => (),
    }
}

/// The parser splits text at every bracket, so neighbors are joined again.
fn push(item: Inline, found: &mut Vec<Inline>) {
    if let (Some(Inline::Text { text: last }), Inline::Text { text }) = (found.last_mut(), &item) {
        last.push_str(text);
    } else {
        found.push(item);
    }
}

fn plain(content: &[Inline]) -> String {
    content
        .iter()
        .map(|item| match item {
            Inline::Text { text } | Inline::Code { text } => text.clone(),
            Inline::Strong { content } | Inline::Emphasis { content } => plain(content),
            Inline::Break => " ".into(),
        })
        .collect()
}

/// Headings without anything below them are no notes.
fn says_something(block: &Block) -> bool {
    match block {
        Block::Heading { .. } | Block::Rule => false,
        Block::Paragraph { content } => !plain(content).trim().is_empty(),
        Block::Code { text } => !text.trim().is_empty(),
        Block::Quote { blocks } => blocks.iter().any(says_something),
        Block::List { items, .. } => items.iter().flatten().any(says_something),
    }
}

fn is_date(text: &str) -> bool {
    let digits = |part: &str, length| {
        (part.len() == length && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
    };
    let mut parts = text.split('-');
    let mut next = |length| parts.next().and_then(|part| digits(part, length));
    let (Some(year), Some(month), Some(day)) = (next(4), next(2), next(2)) else {
        return false;
    };
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        2 => 28 + u32::from(leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    parts.next().is_none() && (1..=days).contains(&day)
}
