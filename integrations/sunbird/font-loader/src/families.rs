/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

const MAX_NAME: usize = 128;

#[derive(Default)]
pub(crate) struct Families(BTreeSet<String>);

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Selection {
    main: String,
    mono: String,
}

fn name_supported(name: &str) -> bool {
    !name.is_empty() && name.trim() == name
        && name.encode_utf16().take(MAX_NAME + 1).count() <= MAX_NAME
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
}

impl Families {
    pub(crate) fn new(installed: Vec<String>) -> Self {
        Self(installed.into_iter().filter(|name| name_supported(name)).collect())
    }

    pub(crate) fn names(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(String::as_str)
    }

    pub(crate) fn selection(&self, main: &str, mono: &str) -> Selection {
        let installed = |name| self.0.get(name).cloned().unwrap_or_default();
        Selection { main: installed(main), mono: installed(mono) }
    }
}

pub(crate) struct Override<T> {
    current: Option<(Selection, T)>,
}

impl<T> Override<T> {
    pub(crate) const fn new() -> Self {
        Self { current: None }
    }

    pub(crate) fn apply<E>(&mut self, choice: Selection, set: impl FnOnce(&str, &str) -> Result<T, E>) -> Result<(), E> {
        if choice.main.is_empty() && choice.mono.is_empty() {
            self.current = None;
        } else if self.current.as_ref().is_none_or(|(current, _)| current != &choice) {
            // Hold the old override until the client accepts its replacement.
            let look = set(&choice.main, &choice.mono)?;
            self.current = Some((choice, look));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::{cell::RefCell, rc::Rc};

    use super::*;

    #[test]
    fn lists_installed_families_once_and_rejects_malformed_names() {
        let installed = Families::new(vec![
            "Segoe UI".to_owned(), "Cascadia Mono".to_owned(), "Segoe UI".to_owned(), "Segoe UI ".to_owned(),
            "Fake\nfont".to_owned(), "Hidden\u{202e} name".to_owned(), String::new(), "長".repeat(MAX_NAME + 1),
        ]);
        assert_eq!(installed.names().collect::<Vec<_>>(), ["Cascadia Mono", "Segoe UI"]);
        assert_eq!(installed.selection("Segoe UI", "Removed font"), Selection { main: "Segoe UI".into(), mono: String::new() });
        assert_eq!(installed.selection("", "Cascadia Mono"), Selection { main: String::new(), mono: "Cascadia Mono".into() });
        assert_eq!(installed.selection("segoe ui", "").main, "");
    }

    struct Look {
        name: String,
        events: Rc<RefCell<Vec<String>>>,
    }

    impl Drop for Look {
        fn drop(&mut self) {
            self.events.borrow_mut().push(format!("release {}", self.name));
        }
    }

    #[test]
    fn preserves_the_previous_font_on_failure_and_releases_the_look_for_defaults() {
        let installed = Families::new(vec!["First".to_owned(), "Second".to_owned()]);
        let events = Rc::new(RefCell::new(Vec::new()));
        let set = |main: &str, mono: &str| {
            let name = format!("{main}/{mono}");
            events.borrow_mut().push(format!("set {name}"));
            Ok::<_, ()>(Look { name, events: Rc::clone(&events) })
        };
        let mut current = Override::new();
        current.apply(installed.selection("First", ""), set).unwrap();
        current.apply(installed.selection("First", ""), set).unwrap();
        assert_eq!(current.apply(installed.selection("Second", ""), |_, _| Err(())), Err(()));
        assert_eq!(*events.borrow(), ["set First/"]);
        current.apply(installed.selection("", "Second"), set).unwrap();
        assert_eq!(*events.borrow(), ["set First/", "set /Second", "release First/"]);
        current.apply(installed.selection("", ""), set).unwrap();
        assert_eq!(*events.borrow(), ["set First/", "set /Second", "release First/", "release /Second"]);
    }
}
