insert into samebot.notes(channel,name,body,source,embedding)
    values ($1, coalesce((select name from samebot.notes where channel=$1 and ltrim(name,'/')=$2
        order by updated desc,name limit 1),$2),$3,$4,$5::text::vector)
    on conflict(channel,name) do update set body=excluded.body,source=excluded.source,
      embedding=excluded.embedding,updated=now()
    where $6::text is null or samebot.notes.updated <= $6::text::timestamptz
