//! Config loading.
//!
//! TOML file at `%APPDATA%\stk\config.toml` (`dirs::config_dir()/stk/config.toml`).
//! All keys optional; defaults below.
//!
//! # Store root override
//!
//! The session/stats store root is normally `%LOCALAPPDATA%\stk`
//! (`dirs::data_local_dir()/stk`). If the environment variable `STK_DATA_DIR`
//! is set, it overrides that default entirely (checked BEFORE the dirs-crate
//! default). This exists for test isolation and portable installs.

use serde::Deserialize;
use std::path::PathBuf;

/// How a clamp reaches the agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Delivery {
    /// As a normal tool result: Claude Code reads the first lines and gets the
    /// outline beside them; Codex runs its read on a file holding the outline.
    Result,
    /// As a refused tool call whose reason is the outline (the older behavior).
    Deny,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct Config {
    /// Files at or under this size (bytes) are always allowed. Default 16 KiB.
    pub clamp_threshold: u64,
    /// Threshold for Markdown (`.md`, `.markdown`); never below
    /// `clamp_threshold`. Default 50 KiB: skills, plans and design docs are
    /// read whole, so an outline only adds a call.
    pub markdown_clamp_threshold: u64,
    /// Files with fewer lines than this pass through whole unless they are
    /// over four times their threshold: an outline of a short file saves
    /// little and costs a call. Default 200; 0 turns the floor off.
    pub clamp_min_lines: usize,
    /// How a clamp is delivered. Default `"result"`.
    pub clamp_delivery: Delivery,
    /// Hard cap on outline entry lines. Default 80.
    pub outline_max_lines: usize,
    /// Same-session repeat layer: a second whole-file read of an unchanged
    /// file passes through instead of getting the outline again. Default true.
    pub dedup: bool,
    /// Glob patterns always allowed through (e.g. ["*.lock"]).
    pub exclude: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            clamp_threshold: 16384,
            markdown_clamp_threshold: 51200,
            clamp_min_lines: 200,
            clamp_delivery: Delivery::Result,
            outline_max_lines: 80,
            dedup: true,
            exclude: Vec::new(),
        }
    }
}

impl Config {
    /// Path of the config file (may not exist).
    pub fn path() -> Option<PathBuf> {
        if let Some(path) = std::env::var_os("STK_CONFIG_FILE").filter(|p| !p.is_empty()) {
            return Some(PathBuf::from(path));
        }
        dirs::config_dir().map(|d| d.join("stk").join("config.toml"))
    }

    /// Load config from disk, falling back to defaults on any problem (fail-open).
    pub fn load() -> Config {
        let Some(path) = Self::path() else {
            return Config::default();
        };
        match std::fs::read_to_string(&path) {
            Ok(text) => toml::from_str(&text).unwrap_or_default(),
            Err(_) => Config::default(),
        }
    }

    /// Size (bytes) at or under which `file_path` is always allowed.
    pub fn threshold_for(&self, file_path: &str) -> u64 {
        let ext = std::path::Path::new(file_path)
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase());
        match ext.as_deref() {
            Some("md" | "markdown") => self.clamp_threshold.max(self.markdown_clamp_threshold),
            _ => self.clamp_threshold,
        }
    }

    /// True if `file_path` matches any exclude glob (matched against the full
    /// path and against the file name).
    ///
    /// Patterns are matched unanchored against the full path (a `**/` prefix
    /// is prepended unless already present), so `docs/*.md` matches
    /// `C:\repo\docs\a.md`. Matching is case-insensitive on Windows.
    pub fn is_excluded(&self, file_path: &str) -> bool {
        let name = std::path::Path::new(file_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let opts = glob::MatchOptions {
            case_sensitive: !cfg!(windows),
            require_literal_separator: false,
            require_literal_leading_dot: false,
        };
        self.exclude.iter().any(|pat| {
            let anchored = if pat.starts_with("**/") || pat.starts_with("**\\") {
                pat.clone()
            } else {
                format!("**/{pat}")
            };
            let full = glob::Pattern::new(&anchored)
                .map(|p| p.matches_with(file_path, opts))
                .unwrap_or(false);
            let by_name = glob::Pattern::new(pat)
                .map(|p| p.matches_with(&name, opts))
                .unwrap_or(false);
            full || by_name
        })
    }

    /// Exclude patterns that fail to parse as globs (silently inert during
    /// matching; surfaced by `stk config`).
    pub fn invalid_excludes(&self) -> Vec<String> {
        self.exclude
            .iter()
            .filter(|pat| glob::Pattern::new(pat).is_err())
            .cloned()
            .collect()
    }
}

/// Resolve the store root: `STK_DATA_DIR` env var first, then
/// `dirs::data_local_dir()/stk`.
pub fn store_root() -> PathBuf {
    if let Ok(dir) = std::env::var("STK_DATA_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("stk")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults() {
        let c = Config::default();
        assert_eq!(c.clamp_threshold, 16384);
        assert_eq!(c.markdown_clamp_threshold, 51200);
        assert_eq!(c.outline_max_lines, 80);
        assert_eq!(c.clamp_min_lines, 200);
        assert_eq!(c.clamp_delivery, Delivery::Result);
        assert!(c.dedup);
        assert!(c.exclude.is_empty());
        let c: Config = toml::from_str("clamp_delivery = \"deny\"\nclamp_min_lines = 0").unwrap();
        assert_eq!(c.clamp_delivery, Delivery::Deny);
        assert_eq!(c.clamp_min_lines, 0);
    }

    #[test]
    fn markdown_threshold_applies_to_markdown_only_and_never_lowers() {
        let c = Config::default();
        assert_eq!(c.threshold_for("C:\\repo\\.claude\\skills\\x\\SKILL.md"), 51200);
        assert_eq!(c.threshold_for("C:\\repo\\notes.MARKDOWN"), 51200);
        assert_eq!(c.threshold_for("C:\\repo\\main.rs"), 16384);
        let c: Config = toml::from_str("clamp_threshold = 65536").unwrap();
        assert_eq!(c.threshold_for("a.md"), 65536);
    }

    #[test]
    fn partial_toml_fills_defaults() {
        let c: Config = toml::from_str("clamp_threshold = 1024").unwrap();
        assert_eq!(c.clamp_threshold, 1024);
        assert_eq!(c.outline_max_lines, 80);
        assert!(c.dedup);
    }

    #[test]
    fn exclude_glob_matches_file_name() {
        let c: Config = toml::from_str(r#"exclude = ["*.lock"]"#).unwrap();
        assert!(c.is_excluded("C:\\repo\\Cargo.lock"));
        assert!(!c.is_excluded("C:\\repo\\main.rs"));
    }

    #[test]
    fn exclude_glob_directory_scoped_matches_absolute_path() {
        let c: Config = toml::from_str(r#"exclude = ["docs/*.md", "src/generated/*"]"#).unwrap();
        assert!(c.is_excluded("C:\\repo\\docs\\a.md"));
        assert!(c.is_excluded("C:\\repo\\src\\generated\\api.rs"));
        assert!(!c.is_excluded("C:\\repo\\src\\main.rs"));
    }

    #[cfg(windows)]
    #[test]
    fn exclude_glob_case_insensitive_on_windows() {
        let c: Config = toml::from_str(r#"exclude = ["*.lock"]"#).unwrap();
        assert!(c.is_excluded("C:\\repo\\CARGO.LOCK"));
    }

    #[test]
    fn invalid_exclude_patterns_reported() {
        let c: Config = toml::from_str(r#"exclude = ["*.lock", "[bad"]"#).unwrap();
        assert_eq!(c.invalid_excludes(), vec!["[bad".to_string()]);
        assert!(c.is_excluded("C:\\repo\\Cargo.lock"), "valid patterns still work");
    }

    #[test]
    fn store_root_env_override() {
        // Serial-safe: this is the only test touching STK_DATA_DIR.
        std::env::set_var("STK_DATA_DIR", "C:\\tmp\\stk-test-root");
        assert_eq!(store_root(), PathBuf::from("C:\\tmp\\stk-test-root"));
        std::env::remove_var("STK_DATA_DIR");
        let def = store_root();
        assert!(def.ends_with("stk"));
    }
}
