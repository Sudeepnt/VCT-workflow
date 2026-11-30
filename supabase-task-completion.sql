-- Apply before releasing the task completion UI. An unknown historical time stays NULL.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.tasks add column if not exists completed_at timestamptz;

create or replace function public.set_task_completion_time()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  if new.status is distinct from 'Done' then
    new.completed_at := null;
  elsif tg_op = 'INSERT' then
    new.completed_at := clock_timestamp();
  elsif old.status is distinct from 'Done' then
    new.completed_at := clock_timestamp();
  else
    new.completed_at := old.completed_at;
  end if;
  return new;
end;
$$;

drop trigger if exists set_task_completion_time on public.tasks;
create trigger set_task_completion_time
before insert or update on public.tasks
for each row execute function public.set_task_completion_time();

commit;
