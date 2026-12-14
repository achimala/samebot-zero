use super::*;
use futures_util::future::join_all;
use std::{sync::Arc, time::Instant};
use tokio::sync::Mutex;

#[derive(Default)]
struct Index {
    names: Vec<String>,
    // First exact names, then aliases. Each list is longest phrases first.
    terms: [Vec<(usize, Vec<String>)>; 2],
}
type CachedIndex = Option<(Instant, Arc<Index>)>;
#[derive(Clone, Default)]
pub struct Subjects(Arc<Mutex<CachedIndex>>);

fn words(input: &str) -> Vec<String> {
    let text = input.to_lowercase().replace(['’', '`'], "'");
    let mut tokens = Vec::new();
    let mut word = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_alphanumeric() {
            word.push(c);
            continue;
        }
        if !word.is_empty() {
            tokens.push(std::mem::take(&mut word))
        }
        if c == '\'' && chars.peek() == Some(&'s') {
            let mut rest = chars.clone();
            rest.next();
            if !rest.next().is_some_and(|c| c.is_alphanumeric() || c == '_') {
                chars.next();
            }
        }
    }
    if !word.is_empty() {
        tokens.push(word)
    }
    tokens
}

fn folder(name: &str) -> String {
    name.to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}
impl Index {
    fn new(names: Vec<String>, aliases: Vec<Vec<String>>) -> Self {
        let mut terms = [vec![], vec![]];
        for (i, name) in names.iter().enumerate() {
            terms[0].push((i, words(name)));
            if let Some(list) = aliases.get(i) {
                terms[1].extend(list.iter().map(|alias| (i, words(alias))));
            }
        }
        for list in &mut terms {
            list.sort_by_key(|(_, term)| std::cmp::Reverse(term.len()))
        }
        Self { names, terms }
    }

    fn target(&self, input: &str) -> String {
        let typed = words(input).concat();
        self.terms
            .iter()
            .flatten()
            .find(|(_, term)| term.concat() == typed)
            .map(|(id, _)| self.names[*id].clone())
            .unwrap_or_else(|| folder(input))
    }

    fn resolve(&self, prompt: &str, explicit: Option<&[&str]>) -> Vec<String> {
        if let Some(names) = explicit {
            return names
                .iter()
                .copied()
                .filter(|name| self.names.iter().any(|s| s == name))
                .map(String::from)
                .collect();
        }
        let tokens = words(prompt);
        let mut taken = vec![false; tokens.len()];
        let mut positions = vec![usize::MAX; self.names.len()];
        for (id, term) in self.terms.iter().flatten() {
            let joined = term.concat();
            if joined.chars().count() < 2 {
                continue;
            }
            for (start, word) in tokens.iter().enumerate() {
                if taken[start] {
                    continue;
                }
                let end = start + term.len();
                if tokens.get(start..end) == Some(term.as_slice())
                    && !taken[start..end].contains(&true)
                {
                    taken[start..end].fill(true);
                } else if term.len() > 1 && *word == joined {
                    taken[start] = true;
                } else {
                    continue;
                }
                positions[*id] = positions[*id].min(start);
            }
        }
        // Allow "superdarien", never suffix typos like "tyrusss".
        for (i, word) in tokens.iter().enumerate() {
            if taken[i] {
                continue;
            }
            for (id, name) in self.names.iter().enumerate() {
                let name = words(name).concat();
                let len = name.chars().count();
                if len >= 3
                    && word.chars().count() >= len + 2
                    && word.find(&name).is_some_and(|at| at > 0)
                {
                    positions[id] = positions[id].min(i);
                    break;
                }
            }
        }
        let mut ids: Vec<_> = (0..self.names.len())
            .filter(|i| positions[*i] != usize::MAX)
            .collect();
        ids.sort_by_key(|i| positions[*i]);
        ids.into_iter().map(|i| self.names[i].clone()).collect()
    }
}

impl Bot {
    fn bucket(&self, method: Method, path: &str) -> Result<reqwest::RequestBuilder> {
        let key = required("SUPABASE_SERVICE_ROLE_KEY")?;
        Ok(self
            .http
            .request(
                method,
                format!("{}/storage/v1/object/{path}", required("SUPABASE_URL")?),
            )
            .bearer_auth(&key)
            .header("apikey", key))
    }

    async fn list_bucket(&self, prefix: &str) -> Result<Vec<String>> {
        let mut names = vec![];
        let mut offset = 0;
        loop {
            #[derive(Deserialize)]
            struct Entry {
                name: String,
                id: Option<String>,
            }
            let rows = self
                .bucket(Method::POST, "list/reference-images")?
                .json(&json!({"prefix":prefix,"limit":100,"offset":offset}))
                .send()
                .await?
                .error_for_status()?
                .json::<Vec<Entry>>()
                .await?;
            for row in &rows {
                let name = row.name.as_str();
                if row.id.is_none() == prefix.is_empty()
                    && name != "aliases.json"
                    && !name.is_empty()
                    && !name.contains(['/', '\\', '?', '#', '%'])
                    && name != "."
                    && name != ".."
                {
                    names.push(name.to_owned())
                }
            }
            if rows.len() < 100 {
                break;
            }
            offset += rows.len();
        }
        Ok(names)
    }

    async fn aliases(&self, subject: &str) -> Result<Vec<String>> {
        let response = self
            .bucket(
                Method::GET,
                &format!("reference-images/{subject}/aliases.json"),
            )?
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(vec![]);
        }
        Ok(response.error_for_status()?.json().await?)
    }
    async fn subject_index(&self) -> Result<Arc<Index>> {
        let mut cached = self.subjects.0.lock().await;
        if let Some((at, index)) = &*cached
            && at.elapsed() < Duration::from_secs(300)
        {
            return Ok(index.clone());
        }
        let names = self.list_bucket("").await?;
        let aliases = join_all(names.iter().map(async |name| {
            optional(Log::ReferenceLookupFailed, self.aliases(name).await).unwrap_or_default()
        }))
        .await;
        let index = Arc::new(Index::new(names, aliases));
        *cached = Some((Instant::now(), index.clone()));
        Ok(index)
    }
    pub async fn list_subjects(&self) -> Result<Vec<String>> {
        Ok(self.subject_index().await?.names.clone())
    }

    async fn photo(&self, subject: &str, file: &str) -> Result<Value> {
        let res = self
            .bucket(Method::GET, &format!("reference-images/{subject}/{file}"))?
            .send()
            .await?;
        Ok(image_input(&limited_bytes(res).await?)?.part())
    }
    pub(super) async fn references(
        &self,
        prompt: &str,
        explicit: Option<&[&str]>,
    ) -> Result<prompt::Photos> {
        let names = self.subject_index().await?.resolve(prompt, explicit);
        let mut all = vec![];
        let mut count = 0;
        for name in names {
            let Some(mut files) =
                optional(Log::ReferenceLookupFailed, self.list_bucket(&name).await)
            else {
                continue;
            };
            fastrand::shuffle(&mut files);
            let photos = join_all(files.iter().take(3).map(|file| self.photo(&name, file))).await;
            let images: Vec<_> = photos
                .into_iter()
                .filter_map(|r| optional(Log::ReferenceLookupFailed, r))
                .collect();
            if !images.is_empty() {
                count += images.len();
                all.push((name, images));
                if count >= prompt::MAX_IMAGES {
                    break;
                }
            }
        }
        Ok(all)
    }

    pub(super) async fn remember_image(&self, name: &str, url: &str, id: &str) -> Result<String> {
        if folder(name).len() < 2 {
            return Ok("Couldn't save that. Names need at least 2 letters or digits.".into());
        }
        let Some(bytes) = optional(Log::ReferenceLookupFailed, self.attachment(url).await) else {
            return Ok("Failed to download the image".into());
        };
        let Ok(format) = image::guess_format(&bytes) else {
            return Ok("Please provide a valid image file".into());
        };
        let mime = format.to_mime_type();
        ensure!(
            matches!(
                mime,
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            ),
            "unsupported image"
        );
        let index = self.subject_index().await?;
        let target = index.target(name);
        let id = id.parse::<u64>()?;
        self.bucket(
            Method::POST,
            &format!("reference-images/{target}/{id}.{}", &mime[6..]),
        )?
        .header("content-type", mime)
        .body(bytes)
        .send()
        .await?
        .error_for_status()?;
        *self.subjects.0.lock().await = None;
        if !index.names.contains(&target) {
            return Ok(format!(
                "Created new entity **{target}** with 1 reference image. Use this name in image/emoji prompts to include their likeness!"
            ));
        }
        let count = self.list_bucket(&target).await?.len();
        let suffix = if count == 1 { "" } else { "s" };
        let label = if target != name.trim().to_lowercase() {
            format!("existing entity **{target}** (matched from \"{name}\")")
        } else {
            format!("**{target}**")
        };
        Ok(format!(
            "Added reference image to {label}. Now has {count} reference image{suffix}."
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn index(names: &[&str]) -> Index {
        Index::new(names.iter().copied().map(String::from).collect(), vec![])
    }
    #[test]
    fn tokenization_and_folder_names() {
        assert_eq!(
            words("Tyrus's face, office-cat!"),
            ["tyrus", "face", "office", "cat"]
        );
        assert_eq!(words("tyrus’s"), ["tyrus"]);
        assert_eq!(folder("  Office Cat "), "office-cat");
    }
    #[test]
    fn common_words_and_short_names_are_not_fuzzy_matches() {
        for (prompt, name) in [
            (
                "tyrus with his skin peeling off, saying \"in not an llm 😡\". Puffed cheeks",
                "anshu",
            ),
            ("in the middle of nowhere", "anshu"),
            ("an apple a day keeps the doctor away", "office-cat"),
            ("look at that", "cat"),
            ("draw a cool boat", "oa"),
            ("", "tyrus"),
            ("a b c d", "tyrus"),
        ] {
            assert!(index(&[name]).resolve(prompt, None).is_empty(), "{prompt}");
        }
        assert!(index(&[]).resolve("an image of tyrus", None).is_empty());
        for (typo, name) in [
            ("ansh", "anshu"),
            ("tyruss", "tyrus"),
            ("tyrusss", "tyrus"),
            ("tyru", "tyrus"),
            ("ans", "anshu"),
            ("ty", "tyrus"),
            ("darienbot", "darien"),
        ] {
            assert!(
                index(&[name])
                    .resolve(&format!("generate an image of {typo}"), None)
                    .is_empty(),
                "{typo}"
            );
        }
    }
    #[test]
    fn exact_names_in_prompt_order() {
        let refs = index(&["tyrus", "anshu", "office-cat", "office"]);
        let matches = |text| refs.resolve(text, None);
        for query in [
            "generate an image of tyrus",
            "generate an image of TYRUS",
            "cool sunglasses but with tyrus's face",
        ] {
            assert_eq!(matches(query), ["tyrus"]);
        }
        for query in [
            "generate an image of office-cat!",
            "the office cat sleeps",
            "the officecat sleeps",
        ] {
            assert_eq!(matches(query), ["office-cat"]);
        }
        assert_eq!(matches("anshu and tyrus together"), ["anshu", "tyrus"]);
        assert_eq!(
            refs.resolve("tyrus", Some(&["anshu", "unknown"])),
            ["anshu"]
        );
        assert!(refs.resolve("tyrus", Some(&[])).is_empty());
    }
    #[test]
    fn aliases_and_upload_target() {
        let refs = Index::new(
            vec!["tyrus".into(), "mchang".into()],
            vec![
                vec!["ty-bot".into(), "tyrus-bot".into(), "tyrus-robot".into()],
                vec!["guy".into()],
            ],
        );
        assert_eq!(refs.resolve("an image of tyrus-bot", None), ["tyrus"]);
        assert_eq!(refs.resolve("draw the big guy", None), ["mchang"]);
        assert_eq!(refs.target("Ty Bot"), "tyrus");
        assert_eq!(refs.target("Office Cat"), "office-cat");
    }
    #[test]
    fn compounds_resolve_once_without_unrelated_people() {
        let refs = index(&["darien", "cody"]);
        for query in [
            "samebot draw Darien standing next to a superdarien which is 2x wider in each dimension, standing next to a long Darien who is 2x taller but same width and depth",
            "draw Darien standing next to a superdarien",
            "draw a superdarien",
            "draw Darien and a superdarien",
        ] {
            assert_eq!(refs.resolve(query, None), ["darien"])
        }
    }
}
