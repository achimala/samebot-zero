use super::*;

#[derive(Deserialize)]
struct File {
    id: String,
    path: String,
}

#[derive(Deserialize)]
struct Page {
    data: Vec<File>,
    has_more: bool,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

impl Bot {
    async fn channel_container(&self, ch: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar!("select container from samebot.computers where channel=$1 and used>now()-interval '19 minutes'",ch).fetch_optional(&self.db).await?)
    }

    pub async fn computer(&self, ch: &str) -> Result<Value> {
        let existing = self.channel_container(ch).await?;
        Ok(
            json!({"type":"code_interpreter","container":existing.map(Value::String).unwrap_or(json!({"type":"auto"}))}),
        )
    }

    // Paths select entries from this channel's provider listing. Never open a local path.
    pub async fn attachments(&self, ch: &str, paths: &[String]) -> Result<Vec<discord::File>> {
        ensure!(paths.len() <= 10, "too many Discord attachments");
        let container = self
            .channel_container(ch)
            .await?
            .context("computer expired")?;
        ensure!(valid_id(&container), "invalid computer id");
        let base = format!("containers/{container}/files");
        let mut selected = std::collections::HashMap::new();
        for path in paths {
            let relative = path
                .strip_prefix("/mnt/data/")
                .context("invalid attachment path")?;
            ensure!(
                relative
                    .split('/')
                    .all(|part| !matches!(part, "" | "." | ".."))
                    && !relative.contains('\\')
                    && !relative.chars().any(char::is_control),
                "invalid attachment path"
            );
            ensure!(
                selected.insert(path, None).is_none(),
                "duplicate attachment"
            );
        }
        let mut cursors = std::collections::HashSet::new();
        let mut request = self.model.get(&base);
        loop {
            let page: Page = request.send().await?.error_for_status()?.json().await?;
            for file in &page.data {
                if let Some(slot) = selected.get_mut(&file.path) {
                    ensure!(
                        slot.is_none() && valid_id(&file.id),
                        "ambiguous or invalid attachment"
                    );
                    *slot = Some(file.id.clone());
                }
            }
            if !page.has_more {
                break;
            }
            let after = &page.data.last().context("missing file cursor")?.id;
            ensure!(cursors.insert(after.clone()), "repeated file cursor");
            request = self.model.get(&base).query(&[("after", after)]);
        }
        let mut files = Vec::new();
        for path in paths {
            let id = selected
                .remove(path)
                .flatten()
                .context("attachment missing from computer")?;
            let name = path
                .rsplit('/')
                .next()
                .context("missing filename")?
                .to_owned();
            let mut res = self
                .model
                .get(&format!("{base}/{id}/content"))
                .send()
                .await?
                .error_for_status()?;
            let mut bytes = vec![];
            while let Some(chunk) = res.chunk().await? {
                ensure!(
                    bytes.len() + chunk.len() <= 8_000_000,
                    "attachment exceeds Discord limit"
                );
                bytes.extend_from_slice(&chunk);
            }
            files.push(discord::File { name, bytes });
        }
        Ok(files)
    }
}
