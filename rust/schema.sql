create extension if not exists vector;
create schema if not exists samebot;
create table if not exists samebot.events (
 seq bigserial primary key, id text unique not null, channel text not null,
 kind text not null, data jsonb not null, state text not null default 'queued',
 created timestamptz not null default now(), updated timestamptz not null default now()
);
create index if not exists waiting on samebot.events(channel,seq) where state in ('queued','running');
create table if not exists samebot.chat (
 seq bigserial primary key, id text unique not null, channel text not null,
 author text not null, body text not null, created timestamptz not null default now()
);
create index if not exists history on samebot.chat(channel,seq desc);
create index if not exists words on samebot.chat using gin(to_tsvector('simple',body));
create table if not exists samebot.notes (
 channel text not null, name text not null, body text not null, source text not null,
 embedding vector(512), updated timestamptz not null default now(), primary key(channel,name)
);
create table if not exists samebot.actions (
 id text primary key, result jsonb, created timestamptz not null default now()
);
create table if not exists samebot.turns (
 id text primary key, items jsonb not null
);
create table if not exists samebot.usage (
 id text primary key, channel text not null, model text not null,
 tokens jsonb not null, usd double precision not null, created timestamptz not null default now()
);
create table if not exists samebot.jobs (
 id text primary key, channel text not null, thread text not null, task text not null,
 session text, status text not null, pr int, branch text, sha text, created timestamptz not null default now(),
 updated timestamptz not null default now()
);
create table if not exists samebot.assets (
 id text primary key, data jsonb not null, created timestamptz not null default now()
);
create table if not exists public.scrapbook_memories(
 id uuid primary key default gen_random_uuid(), key_message text not null, author text not null,
 context jsonb not null default '[]', created_at timestamptz not null default now()
);
create table if not exists samebot.summaries(
 channel text primary key, through bigint not null, body text not null
);
create table if not exists public.samebot_runtime_locks (
    lock_name text primary key, owner_id text not null,
    expires_at timestamptz not null, updated_at timestamptz not null default now()
);
