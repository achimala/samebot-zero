//! A channel's scratch space lives at the provider. Only file citations from
//! Responses can cause a download, never a URL or file id in model text.
use super::*;

impl Bot {
    pub async fn computer(&self, ch: &str) -> Result<Value> {
        let existing:Option<String>=sqlx::query_scalar("select container from samebot.computers where channel=$1 and used>now()-interval '19 minutes'")
            .bind(ch).fetch_optional(&self.db).await?;
        Ok(
            json!({"type":"code_interpreter","container":existing.map(Value::String).unwrap_or(json!({"type":"auto"}))}),
        )
    }

    pub async fn answer(&self, ch: &str, id: &str, items: &[Value]) -> Result<String> {
        let mut text = model::text(&json!({"output":[items.last()]}));
        let mut count = 0;
        for part in items
            .iter()
            .rev()
            .take_while(|item| item["role"] != "user")
            .flat_map(|v| v["content"].as_array().into_iter().flatten())
        {
            for citation in part["annotations"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|a| a["type"] == "container_file_citation")
            {
                let container = s(citation, "container_id");
                let file = s(citation, "file_id");
                let name = s(citation, "filename")
                    .rsplit('/')
                    .next()
                    .unwrap_or_default();
                if count >= 10
                    || name.is_empty()
                    || ![container, file].iter().all(|id| {
                        !id.is_empty()
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    })
                {
                    continue;
                }
                let owned=items.iter().any(|x|x["type"]=="code_interpreter_call"&&x["container_id"]==container)
                    || sqlx::query_scalar::<_,bool>("select exists(select from samebot.computers where channel=$1 and container=$2)").bind(ch).bind(container).fetch_one(&self.db).await?;
                if !owned {
                    continue;
                }
                self.once(&format!("file-{id}-{file}"), async {
                    let mut res = self
                        .model
                        .get(&format!("containers/{container}/files/{file}/content"))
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
                    self.discord.file(ch, name, bytes, "").await?;
                    Ok(json!(true))
                })
                .await?;
                count += 1;
                text = text
                    .replace(&format!("(sandbox:/mnt/data/{name})"), "")
                    .replace(&format!("[{name}]"), name);
            }
        }
        Ok(text)
    }
}
