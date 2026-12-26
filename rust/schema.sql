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

-- Only digests of link secrets are stored. Billing history outlives unlink/relink.
create table if not exists samebot.link_tickets (
 digest text primary key, actor text not null, phase text not null,
 expires timestamptz not null default now()+interval '10 minutes'
);
alter table samebot.link_tickets add column if not exists request jsonb;
create table if not exists samebot.coding_accounts (
 actor text not null, provider text not null, credential bytea not null,
 version uuid not null default gen_random_uuid(), job_limit int not null check(job_limit between 1 and 5000),
 monthly_limit int not null check(monthly_limit between job_limit and 50000),
 primary key(actor,provider)
);
create table if not exists samebot.coding_runs (
 id text primary key, actor text not null, provider text not null, version uuid not null,
 channel text not null, task text not null, pr int, revision text,
 cap int not null, cost int, state text not null default 'pending',
 created timestamptz not null default now(), approved timestamptz
);
create index if not exists coding_spend on samebot.coding_runs(actor,approved);
alter table samebot.jobs add column if not exists review_message text;
alter table samebot.jobs add column if not exists deployed_message text;
alter table samebot.jobs add column if not exists requester text;
-- Empty guild denotes a DM. NULL means the job has no delegated Discord access.
alter table samebot.jobs add column if not exists requester_guild text;
alter table samebot.jobs add column if not exists run_id text references samebot.coding_runs(id);
alter table samebot.jobs add column if not exists scheduled boolean not null default false;
alter table samebot.jobs add column if not exists environment text
 check (environment is null or environment in ('private','archive','network') and branch is null and run_id is null
 and (environment='network' or (not scheduled and requester is not null and requester_guild is not null and channel=thread)));
-- Pin the resolved choice across worker replacement and interrupted uploads.
alter table samebot.jobs add column if not exists background_model text
 check (background_model is null or (environment is not null and background_model in ('astra','sol','terra')));

alter table samebot.chat add column if not exists images jsonb not null default '[]';
alter table samebot.chat add column if not exists reply text not null default '';
-- One message owner. Old rows have unknown identity until seen again on Discord.
-- An erased snowflake must survive stale pages and queued gateway events.
alter table samebot.chat add column if not exists author_id text;
alter table samebot.chat add column if not exists original text;
alter table samebot.chat add column if not exists reply_id text;
alter table samebot.chat add column if not exists edited timestamptz;
alter table samebot.chat add column if not exists origin text not null default 'live'
 check (origin in ('live','history','deleted'));
-- An archive walk can insert years of history above the live summary cursor.
-- Keep recent context and consolidation independent of the size of that walk.
create index if not exists live_seq on samebot.chat(channel,seq desc) where origin='live';
create index if not exists live_time on samebot.chat(channel,created desc,seq desc) where origin='live';
create index if not exists chat_reply on samebot.chat(channel,reply_id) where reply_id is not null;

create table if not exists samebot.computers (
 channel text primary key, container text not null unique, used timestamptz not null default now()
);

-- Times are Unix seconds. Recurrence is evaluated in the schedule's wall clock.
create table if not exists samebot.schedules (
 id bigserial primary key, channel text not null, creator text not null, task text not null,
 zone text not null, cadence text not null check(cadence in ('once','daily','weekly','weekdays','monthly')),
 due bigint, remaining int check(remaining>0), cancelled boolean not null default false,
 anchor_day int not null, created timestamptz not null default now()
);
-- One durable timer per built-in task. Existing agent schedules have no built-in payload.
alter table samebot.schedules add column if not exists builtin jsonb
 check (builtin is null or (
   (cadence='daily' and builtin in ('{"task":"daily"}','{"task":"summary"}'))
   or (cadence='once' and builtin->>'task'='idle' and jsonb_typeof(builtin->'last')='string')
 ) is true);
create unique index if not exists builtin_timer on samebot.schedules ((builtin->>'task'));
create index if not exists due_schedules on samebot.schedules(due) where due is not null;
alter table samebot.usage add column if not exists scheduled boolean not null default false;

-- Apply to new writes on existing installations without scanning historical rows.
do $$ begin
 if not exists (select from pg_constraint where conrelid='samebot.events'::regclass and conname='event_state_history') then
  -- Previous builds prefixed every cached preview with the referenced ID.
  -- Restore the link before a delete can race the first archive walk.
  update samebot.chat set reply_id=substring(reply from '^\[msg ([0-9]{1,20})\]')
    where reply_id is null and reply<>'';
  alter table samebot.events drop constraint if exists event_state;
  alter table samebot.events add constraint event_state_history check (
   state in ('queued','running','done','failed') and kind in
   ('MESSAGE_CREATE','MESSAGE_UPDATE','MESSAGE_DELETE','MESSAGE_DELETE_BULK','MESSAGE_REACTION_ADD','INTERACTION_CREATE','CODING_LINKED','SCHEDULE','WAKE')
  ) not valid;
 end if;
 if not exists (select from pg_constraint where conrelid='samebot.jobs'::regclass and conname='job_start_private') then
  -- The only session without a submitted model turn is a private upload.
  alter table samebot.jobs drop constraint if exists job_state;
  alter table samebot.jobs add constraint job_start_private check (
    status<>'starting' or session is null or (environment is not null and environment in ('private','archive') and session<>'')
  ) not valid;
  alter table samebot.jobs add constraint job_state check (
   status in ('queued','starting','running','publishing','blocked','done','failed','review','feedback','merged','superseded')
   and (status<>'queued' or session is null)
   and (status not in ('running','publishing') or (nullif(session,'') is not null and (branch is null)=(sha is null)))
   and (status not in ('review','feedback','merged') or pr is not null)
   and (pr is null or nullif(sha,'') is not null)
   and (run_id is null or (branch is not null and requester is not null))
  ) not valid;

 end if;
 if not exists (select from pg_constraint where conrelid='samebot.schedules'::regclass and conname='schedule_state') then
  alter table samebot.schedules add constraint schedule_state check (
   anchor_day between 1 and 31 and (due is null or (not cancelled and (cadence<>'once' or remaining is not distinct from 1)))
  ) not valid;
  alter table samebot.coding_runs add constraint run_state check (
   state in ('pending','approved','finished') and (state='pending')=(approved is null)
   and (pr is null)=(revision is null)
  ) not valid;
 end if;
end $$;

-- Each walk visits a contiguous interval [before_id, newest_id] newest first.
-- A null cursor denotes a verified tail. With no completion time, a restored
-- seed still needs to fetch messages newer than newest_id on first activation.
create table if not exists samebot.history_sync (
 channel text primary key,
 newest_id text, before_id text, started timestamptz not null default now(),
 completed timestamptz, last_page timestamptz,
 scanned bigint not null default 0, excluded bigint not null default 0,
 check (completed is null or before_id is null),
 check (before_id is null or newest_id is not null)
);
create index if not exists chat_snowflake on samebot.chat(channel,lpad(id,20,'0'));

-- Queued work can still be started without a network. Already running legacy
-- sessions with a delegated caller must stop before any further reads.
update samebot.jobs set environment='private' where environment is null and status='queued'
 and branch is null and run_id is null and not scheduled and requester is not null and requester_guild is not null and channel=thread;

-- A held job and each of its in-flight calls count against the same ledger.
-- Keep the answer only until the session consumes it, for transport replay.
alter table samebot.usage add column if not exists research_job text;
alter table samebot.usage add column if not exists replay text;
create index if not exists pending_answers on samebot.usage(research_job) where replay is not null;

create table if not exists samebot.reactions (
 channel text not null,
 message_id text not null,
 emoji text not null,
 user_id text not null,
 author text not null,
 created timestamptz not null default now(),
 primary key (channel, message_id, emoji, user_id)
);
