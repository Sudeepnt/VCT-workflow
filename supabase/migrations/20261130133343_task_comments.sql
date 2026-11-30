-- Append-only comments, with the same task visibility enforced by tasks RLS.
create table public.task_comments (
  id uuid primary key default gen_random_uuid(),
  task_id text not null references public.tasks(id) on delete cascade,
  content text not null check (char_length(btrim(content)) between 1 and 5000),
  author_label text not null check (char_length(btrim(author_label)) between 1 and 180),
  created_at timestamptz not null default clock_timestamp()
);
create index task_comments_task_created_idx on public.task_comments (task_id, created_at desc, id desc);
alter table public.task_comments enable row level security;
create policy task_comments_read on public.task_comments for select to anon, authenticated
  using (exists (select 1 from public.tasks t where t.id = task_comments.task_id));
create policy task_comments_add on public.task_comments for insert to anon, authenticated
  with check (exists (select 1 from public.tasks t where t.id = task_comments.task_id));
revoke all on public.task_comments from public, anon, authenticated;
grant select on public.task_comments to anon, authenticated;
grant insert (task_id, content, author_label) on public.task_comments to anon, authenticated;
