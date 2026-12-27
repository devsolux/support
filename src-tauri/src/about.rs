//! What the About dialog shows: the running app and the notes of exactly this release, which the build put into it.
#[cfg(test)]
mod changelog;
mod notes;

use crate::{commands::check_window, error::AppResult};
use notes::ReleaseNotes;
use serde::Serialize;
use tauri::{Manager, WebviewWindow};

/// `null` when CHANGELOG.md had no usable entry for the version of the build.
const BUNDLED: &str = include_str!(concat!(env!("OUT_DIR"), "/release-notes.json"));

#[derive(Serialize)]
pub struct About {
    name: String,
    version: String,
    notes: Option<ReleaseNotes>,
}

/// Notes that cannot be read or belong to another version are the same as none.
fn notes_for(running: &str, bundled: &str) -> Option<ReleaseNotes> {
    serde_json::from_str::<Option<ReleaseNotes>>(bundled)
        .ok()
        .flatten()
        .filter(|notes| notes.version == running)
}

/// Works before the workspace opens, and reads nothing outside the app.
#[tauri::command]
pub async fn about(window: WebviewWindow) -> AppResult<About> {
    check_window(&window)?;
    let app = window.app_handle().package_info();
    let version = app.version.to_string();
    Ok(About {
        name: app.name.clone(),
        notes: notes_for(&version, BUNDLED),
        version,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        changelog::release,
        notes::{Block, Inline, ReleaseNotes},
        *,
    };

    const INTRODUCTION: &str = "# Changelog\n\nAll notable changes to this project will be documented in this file.\n\n\
        The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).\n\n";

    /// Four releases, each with a text that no other has.
    fn changelog(footer: &str) -> String {
        format!(
            "{INTRODUCTION}## [Unreleased]\n\n### Added\n\n- only-unreleased\n\n\
             ## [1.10.0] - 2026-03-01\n\n### Added\n\n- only-1.10.0\n\n\
             ## [1.9.0] - 2026-02-01\n\n### Added\n\n- only-1.9.0 with a [private page](https://git.example.invalid/secret)\n\n\
             ### Fixed\n\n- Second category\n\n\
             ## [1.8.0]\n\n### Added\n\n- only-1.8.0\n{footer}"
        )
    }

    fn json(notes: &Option<ReleaseNotes>) -> String {
        serde_json::to_string(notes).unwrap()
    }

    fn words(text: &str) -> Inline {
        Inline::Text { text: text.into() }
    }

    fn paragraph(content: &str) -> Block {
        Block::Paragraph {
            content: vec![words(content)],
        }
    }

    /// The notes of version 1.0.0 with this text below its heading.
    fn body(text: &str) -> Option<Vec<Block>> {
        let changelog = format!("{INTRODUCTION}## [1.0.0] - 2026-01-01\n\n{text}");
        release(&changelog, "1.0.0").map(|notes| notes.blocks)
    }

    #[test]
    fn only_the_running_release_is_selected() {
        let footer = "\n[Unreleased]: https://git.example.invalid/secret/compare/v1.10.0...HEAD\n\
            [1.10.0]: https://git.example.invalid/secret/compare/v1.9.0...v1.10.0\n\
            [1.9.0]: https://git.example.invalid/secret/compare/v1.8.0...v1.9.0\n\
            [1.8.0]: https://git.example.invalid/secret/releases/tag/v1.8.0\n";
        // Private comparison links change nothing, and neither do headings without any link definition.
        for changelog in [changelog(""), changelog(footer)] {
            for (version, date) in [
                ("1.10.0", Some("2026-03-01")),
                ("1.9.0", Some("2026-02-01")),
                ("1.8.0", None),
            ] {
                let notes = release(&changelog, version);
                let payload = json(&notes);
                let notes = notes.expect(version);
                assert_eq!(
                    (notes.version.as_str(), notes.date.as_deref()),
                    (version, date)
                );
                assert!(payload.contains(&format!("only-{version}")), "{payload}");
                assert_eq!(payload.matches("only-").count(), 1, "{payload}");
                for private in ["example.invalid", "http", "Keep a Changelog", "Unreleased"] {
                    assert!(!payload.contains(private), "{private}: {payload}");
                }
            }
            for missing in ["1.9", "1.9.1", "1.11.0", "2.0.0", "v1.9.0", "", "[1.9.0]"] {
                assert_eq!(release(&changelog, missing), None, "{missing}");
            }
        }
    }

    #[test]
    fn categories_keep_their_order_and_a_link_only_its_text() {
        let notes = release(&changelog(""), "1.9.0").unwrap();
        let heading = |title: &str| Block::Heading {
            level: 3,
            content: vec![words(title)],
        };
        let list = |item: &str| Block::List {
            start: None,
            items: vec![vec![paragraph(item)]],
        };
        assert_eq!(
            notes.blocks,
            [
                heading("Added"),
                list("only-1.9.0 with a private page"),
                heading("Fixed"),
                list("Second category"),
            ]
        );
    }

    #[test]
    fn a_prerelease_is_another_version_than_the_stable_one() {
        let changelog =
            "## [2.0.0] - 2026-02-02\n\n- stable\n\n## [2.0.0-rc.1] - 2026-01-02\n\n- candidate\n";
        let notes = |version| json(&release(changelog, version));
        assert!(notes("2.0.0").contains("stable") && !notes("2.0.0").contains("candidate"));
        assert!(
            notes("2.0.0-rc.1").contains("candidate") && !notes("2.0.0-rc.1").contains("stable")
        );
        for missing in ["2.0.0-rc", "2.0.0-rc.10", "2.0.0-beta.1", "2.0.0+1"] {
            assert_eq!(notes(missing), "null", "{missing}");
        }
    }

    #[test]
    fn a_repeated_empty_or_malformed_entry_gives_no_notes() {
        for changelog in [
            "",
            "# Changelog\n",
            "## [1.0.0] - 2026-01-01\n\n- One\n\n## [1.0.0] - 2026-01-02\n\n- Two\n",
            "## [1.0.0] - 2026-01-01\n",
            "## [1.0.0] - 2026-01-01\n\n### Added\n\n### Fixed\n",
            "## [1.0.0] - 2026-01-01\n\n<!-- release marker -->\n\n---\n",
            "## [1.0.0] - 2026-01-01\n\n## [0.9.0]\n\n- Old\n",
            "## [1.0.0] - 2026-01-01\n\n[1.0.0]: https://git.example.invalid/\n",
            "## [1.0.0] - 2026-02-30\n\n- Impossible day\n",
            "## [1.0.0] - 2026-1-1\n\n- Short day\n",
            "## [1.0.0] - soon\n\n- No day\n",
            "## [1.0.0] 2026-01-01\n\n- No dash\n",
            "### [1.0.0] - 2026-01-01\n\n- Another level\n",
            "> ## [1.0.0] - 2026-01-01\n>\n> - Quoted\n",
            "```\n## [1.0.0] - 2026-01-01\n\n- Code\n```\n",
        ] {
            assert_eq!(release(changelog, "1.0.0"), None, "{changelog}");
        }
        assert!(release("## [1.0.0] - 2028-02-29\n\n- Leap day\n", "1.0.0").is_some());
    }

    #[test]
    fn the_last_release_ends_with_the_file_and_line_endings_do_not_matter() {
        let changelog = "## [1.0.0] - 2026-01-01\n\nFirst line\nsecond line\n\n- Last";
        let notes = release(changelog, "1.0.0").unwrap();
        assert_eq!(
            notes.blocks,
            [
                paragraph("First line second line"),
                Block::List {
                    start: None,
                    items: vec![vec![paragraph("Last")]]
                }
            ]
        );
        assert_eq!(
            release(&changelog.replace('\n', "\r\n"), "1.0.0"),
            Some(notes)
        );
        let next = "## [1.0.0]\n\n- Notes\n\n# Appendix\n\nonly-appendix\n";
        assert!(!json(&release(next, "1.0.0")).contains("only-appendix"));
    }

    #[test]
    fn headings_in_code_and_quotations_do_not_end_a_release() {
        let blocks = body(
            "```md\n## [0.9.0] - 2025-01-01\n    indented\n```\n\n> ## [0.8.0]\n>\n> Quoted\n\n- Last\n",
        )
        .unwrap();
        assert_eq!(
            blocks,
            [
                Block::Code {
                    text: "## [0.9.0] - 2025-01-01\n    indented".into()
                },
                Block::Quote {
                    blocks: vec![
                        Block::Heading {
                            level: 2,
                            content: vec![words("[0.8.0]")]
                        },
                        paragraph("Quoted")
                    ]
                },
                Block::List {
                    start: None,
                    items: vec![vec![paragraph("Last")]]
                }
            ]
        );
    }

    #[test]
    fn nested_lists_and_formatting_keep_their_structure() {
        let blocks = body(
            "3. Three **bold *both*** and `code`\n   continued\n   - Nested  \n     after a break\n\n     Second paragraph\n4. Four\n",
        )
        .unwrap();
        let three = vec![
            Block::Paragraph {
                content: vec![
                    words("Three "),
                    Inline::Strong {
                        content: vec![
                            words("bold "),
                            Inline::Emphasis {
                                content: vec![words("both")],
                            },
                        ],
                    },
                    words(" and "),
                    Inline::Code {
                        text: "code".into(),
                    },
                    words(" continued"),
                ],
            },
            Block::List {
                start: None,
                items: vec![vec![
                    Block::Paragraph {
                        content: vec![words("Nested"), Inline::Break, words("after a break")],
                    },
                    paragraph("Second paragraph"),
                ]],
            },
        ];
        assert_eq!(
            blocks,
            [Block::List {
                start: Some(3),
                items: vec![three, vec![paragraph("Four")]]
            }]
        );
    }

    #[test]
    fn html_and_pictures_leave_only_text() {
        let blocks = body(
            "<script>alert(1)</script>\n\nA <b>word</b> and ![a picture](https://git.example.invalid/x.png)<!-- marker -->\n",
        );
        assert_eq!(blocks, Some(vec![paragraph("A word and a picture")]));
    }

    #[test]
    fn notes_are_shown_only_in_the_version_they_were_built_for() {
        let bundled = json(&release(&changelog(""), "1.9.0"));
        assert_eq!(notes_for("1.9.0", &bundled).unwrap().version, "1.9.0");
        for running in ["1.10.0", "1.9.0-rc.1", "1.9", ""] {
            assert_eq!(notes_for(running, &bundled), None, "{running}");
        }
        for unusable in ["null", "", "{", "[]", r#"{"version":"1.9.0"}"#] {
            assert_eq!(notes_for("1.9.0", unusable), None, "{unusable}");
        }
    }

    #[test]
    fn this_build_contains_the_entry_of_its_own_version() {
        let version = env!("CARGO_PKG_VERSION");
        let expected = release(include_str!("../../CHANGELOG.md"), version);
        assert!(expected.is_some());
        assert_eq!(notes_for(version, BUNDLED), expected);
    }
}
