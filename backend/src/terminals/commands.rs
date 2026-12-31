use regex::Regex;
use std::sync::LazyLock;

pub(crate) fn quote_shell(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(crate) fn login_command(command: &str) -> String {
    let script = format!("exec sh -c {}", quote_shell(command));
    let login = format!(
        r#"case "${{SHELL##*/}}" in csh|tcsh) session_shell_flags=-ic ;; *) session_shell_flags=-ilc ;; esac; exec "$SHELL" "$session_shell_flags" {}"#,
        quote_shell(&script)
    );
    format!("exec sh -c {}", quote_shell(&login))
}

pub(super) fn terminal_command(directory: Option<&str>, command: Option<&str>) -> Option<String> {
    let Some(directory) = directory else {
        return command.map(login_command);
    };
    let path = if directory == "~" {
        r#""$HOME""#.to_owned()
    } else if let Some(relative) = directory.strip_prefix("~/") {
        format!(r#""$HOME"/{}"#, quote_shell(relative))
    } else if directory.starts_with('/') {
        quote_shell(directory)
    } else {
        quote_shell(&format!("./{directory}"))
    };
    let command = command.unwrap_or(r#"exec "$SHELL" -i"#);
    Some(login_command(&format!("cd {path} || exit\n{command}")))
}

// The renderer measures terminal text in UTF-16 code units.
pub(crate) fn tail(text: &str, mut units: usize) -> &str {
    if text.len() <= units {
        return text;
    }
    for (index, ch) in text.char_indices().rev() {
        let Some(remaining) = units.checked_sub(ch.len_utf16()) else {
            return &text[index + ch.len_utf8()..];
        };
        units = remaining;
    }
    text
}

pub(crate) fn session_error(output: &str) -> String {
    static VT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:\x1b\]|\u009d)[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)|(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]").unwrap()
    });
    let plain = VT.replace_all(output, "");
    let mut lines: Vec<_> = plain
        .lines()
        .rev()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .take(3)
        .collect();
    lines.reverse();
    tail(&lines.join("\n"), 1024).to_owned()
}
