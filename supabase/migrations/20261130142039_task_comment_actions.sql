alter table public.task_comments
  alter column created_at drop not null,
  add column is_legacy boolean not null default false,
  add column is_deleted boolean not null default false,
  add column updated_at timestamptz,
  add column deleted_at timestamptz,
  add column actor_user_id text,
  add column actor_name text,
  add column actor_role text;

-- Preserve old dependency text without inventing its author or creation time.
insert into public.task_comments(task_id, content, author_label, created_at, is_legacy)
select id, custom_fields->>'dependency_comment', 'User not recorded', null, true
from public.tasks where btrim(coalesce(custom_fields->>'dependency_comment','')) <> '';
create unique index task_comments_legacy_idx on public.task_comments(task_id) where is_legacy;

-- Existing dated comments have enough information to record their original creation.
insert into public.app_audit_logs(id,action,target_table,target_id,target_label,actor_name,details,created_at)
select gen_random_uuid()::text, 'add_comment', 'tasks', c.task_id, t.title,
 c.author_label, jsonb_build_object('comment_id',c.id,'after',c.content), c.created_at
from public.task_comments c join public.tasks t on t.id=c.task_id
where not c.is_legacy and c.created_at is not null;

create policy task_comments_edit on public.task_comments for update to anon, authenticated
using (not is_deleted and exists(select 1 from public.tasks t where t.id=task_comments.task_id))
with check (exists(select 1 from public.tasks t where t.id=task_comments.task_id));
grant insert(actor_user_id,actor_name,actor_role) on public.task_comments to anon, authenticated;
grant update(content,is_deleted,actor_user_id,actor_name,actor_role) on public.task_comments to anon, authenticated;

create function public.stamp_task_comment_change() returns trigger language plpgsql security invoker
set search_path = pg_catalog, public as $$
begin
  if old.is_deleted then raise exception 'Deleted comments cannot be changed'; end if;
  if new.content is distinct from old.content then new.updated_at := clock_timestamp(); end if;
  if new.is_deleted then new.deleted_at := clock_timestamp(); end if;
  return new;
end $$;
create trigger stamp_task_comment_change before update on public.task_comments
for each row execute function public.stamp_task_comment_change();

create function public.audit_task_comment_change() returns trigger language plpgsql security invoker
set search_path = pg_catalog, public as $$
declare v_action text; v_before text; v_title text;
begin
  if tg_op = 'INSERT' then v_action := 'add_comment';
  elsif new.is_deleted and not old.is_deleted then v_action := 'delete_comment'; v_before := old.content;
  elsif new.content is distinct from old.content then v_action := 'edit_comment'; v_before := old.content;
  else return new;
  end if;
  select title into v_title from public.tasks where id=new.task_id;
  insert into public.app_audit_logs(id,action,target_table,target_id,target_label,actor_user_id,actor_name,actor_role,details)
  values(gen_random_uuid()::text,v_action,'tasks',new.task_id,v_title,new.actor_user_id,
    coalesce(nullif(new.actor_name,''),new.author_label),new.actor_role,
    jsonb_build_object('comment_id',new.id,'before',v_before,'after',case when new.is_deleted then null else new.content end));
  return new;
end $$;
create trigger audit_task_comment_change after insert or update on public.task_comments
for each row execute function public.audit_task_comment_change();
revoke all on function public.stamp_task_comment_change() from public;
revoke all on function public.audit_task_comment_change() from public;
