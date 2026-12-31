-- 990crm 회원권 양도: 양도 기록 표 + 한 번에 저장하는 함수 2개 (서버 crm 함수 전용)
-- 주는 분 이용권 끝내기 · 받는 분 이용권 만들기 · 락커 넘기기 · 수수료를 한 묶음으로 저장한다 (중간에 하나라도 안 되면 전부 안 바뀐다)
-- 되돌리기: drop function if exists public.crm_transfer_run(jsonb); drop function if exists public.crm_transfer_undo(jsonb); (양도 기록은 crm_transfers 표에 남겨 둔다)

create table if not exists public.crm_transfers (
  id uuid primary key default gen_random_uuid(),
  from_member uuid references public.crm_members(id) on delete set null,
  to_member uuid references public.crm_members(id) on delete set null,
  from_name text not null,
  to_name text not null,
  last_on date not null,                       -- 주는 분 마지막 이용일
  items jsonb not null default '[]'::jsonb,    -- 무엇을 넘겼나 (화면용)
  ops jsonb not null default '{}'::jsonb,      -- 되돌릴 때 쓰는 앞뒤 값
  fee integer not null default 0,
  payment_id uuid,
  payer uuid,
  new_member boolean not null default false,   -- 받는 분을 이 양도 때 새로 넣었나
  note text,
  staff_name text,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by text
);
create index if not exists crm_transfers_from_idx on public.crm_transfers(from_member);
create index if not exists crm_transfers_to_idx on public.crm_transfers(to_member);
alter table public.crm_transfers enable row level security;
revoke all on public.crm_transfers from anon, authenticated;
grant all on public.crm_transfers to service_role;

create or replace function public.crm_transfer_run(j jsonb)
returns jsonb
language plpgsql
set search_path = public
as $fn$
declare
  v_from uuid := (j->>'from')::uuid;
  v_to uuid := (j->>'to')::uuid;
  o jsonb; x jsonb; n int; p crm_passes; l crm_locker_assignments;
  before_p jsonb := '[]'; before_l jsonb := '[]';
begin
  if v_from is null or v_to is null or v_from = v_to then raise exception 'TR_BAD'; end if;
  if j->'new_member' is not null and jsonb_typeof(j->'new_member') = 'object' then
    x := j->'new_member';
    if exists (select 1 from crm_members where phone = x->>'phone') then raise exception 'TR_PHONE'; end if;
    insert into crm_members(id, name, phone, stage, checkin_code, counselor, source)
      values (v_to, x->>'name', x->>'phone', '체험·신규', x->>'checkin_code', x->>'counselor', x->>'source');
  end if;
  perform 1 from crm_members where id in (v_from, v_to) order by id for update;
  get diagnostics n = row_count;
  if n <> 2 then raise exception 'TR_MEMBER'; end if;

  for o in select * from jsonb_array_elements(coalesce(j->'pass_ops', '[]')) loop
    select * into p from crm_passes where id = (o->>'id')::uuid for update;
    if not found or p.member_id <> v_from
       or p.status is distinct from o->'was'->>'status'
       or p.starts_on is distinct from (o->'was'->>'starts_on')::date
       or p.ends_on is distinct from (o->'was'->>'ends_on')::date
       or p.remaining_count is distinct from (o->'was'->>'remaining_count')::int
    then raise exception 'TR_CHANGED'; end if;
    before_p := before_p || jsonb_build_object('id', p.id, 'was', o->'was', 'set', o->'set');
    update crm_passes set status = o->'set'->>'status', ends_on = (o->'set'->>'ends_on')::date,
      remaining_count = (o->'set'->>'remaining_count')::int where id = p.id;
  end loop;
  for x in select * from jsonb_array_elements(coalesce(j->'pass_new', '[]')) loop
    insert into crm_passes(id, member_id, product_id, product_name, category, status, starts_on, ends_on, total_count, remaining_count, trainer, price_paid, registered_on)
    values ((x->>'id')::uuid, v_to, (x->>'product_id')::uuid, x->>'product_name', x->>'category', x->>'status', (x->>'starts_on')::date, (x->>'ends_on')::date,
      (x->>'total_count')::int, (x->>'remaining_count')::int, x->>'trainer', 0, (x->>'registered_on')::date);
  end loop;

  for o in select * from jsonb_array_elements(coalesce(j->'lock_ops', '[]')) loop
    select * into l from crm_locker_assignments where id = (o->>'id')::uuid for update;
    if not found or l.member_id <> v_from
       or l.status is distinct from o->'was'->>'status'
       or l.starts_on is distinct from (o->'was'->>'starts_on')::date
       or l.ends_on is distinct from (o->'was'->>'ends_on')::date
    then raise exception 'TR_CHANGED'; end if;
    before_l := before_l || jsonb_build_object('id', l.id, 'was', o->'was', 'set', o->'set');
    update crm_locker_assignments set status = o->'set'->>'status', ends_on = (o->'set'->>'ends_on')::date where id = l.id;
  end loop;
  for x in select * from jsonb_array_elements(coalesce(j->'lock_new', '[]')) loop
    if exists (select 1 from crm_locker_assignments a where a.locker_no = (x->>'locker_no')::int and a.member_id <> v_to and a.status in ('사용 중', '예정', '홀딩')
      and (a.ends_on is null or a.ends_on >= (x->>'starts_on')::date) and (a.starts_on is null or a.starts_on <= (x->>'ends_on')::date))
    then raise exception 'TR_LOCKER'; end if;
    insert into crm_locker_assignments(id, locker_no, member_id, status, starts_on, ends_on, billing)
    values ((x->>'id')::uuid, (x->>'locker_no')::int, v_to, x->>'status', (x->>'starts_on')::date, (x->>'ends_on')::date, '기간 결제');
  end loop;

  if jsonb_typeof(j->'payment') = 'object' then
    x := j->'payment';
    insert into crm_payments(id, member_id, amount, method, kind, staff_name, item)
      values ((x->>'id')::uuid, (x->>'member_id')::uuid, (x->>'amount')::int, x->>'method', '추가', x->>'staff_name', x->>'item');
    update crm_members set lifetime_paid = coalesce(lifetime_paid, 0) + (x->>'amount')::int where id = (x->>'member_id')::uuid;
  end if;

  insert into crm_events(member_id, kind, body, staff_name)
    select (e->>'member_id')::uuid, '양도', left(e->>'body', 500), j->>'staff' from jsonb_array_elements(coalesce(j->'events', '[]')) e;
  insert into crm_transfers(id, from_member, to_member, from_name, to_name, last_on, items, ops, fee, payment_id, payer, new_member, note, staff_name)
    values ((j->>'id')::uuid, v_from, v_to, j->>'from_name', j->>'to_name', (j->>'last_on')::date, coalesce(j->'items', '[]'),
      jsonb_build_object('pass', before_p, 'lock', before_l, 'pass_new', coalesce(j->'pass_new', '[]'), 'lock_new', coalesce(j->'lock_new', '[]')),
      coalesce((j->'payment'->>'amount')::int, 0), (j->'payment'->>'id')::uuid, (j->'payment'->>'member_id')::uuid,
      coalesce(jsonb_typeof(j->'new_member') = 'object', false), j->>'note', j->>'staff');
  return jsonb_build_object('ok', true, 'id', j->>'id');
end
$fn$;

create or replace function public.crm_transfer_undo(j jsonb)
returns jsonb
language plpgsql
set search_path = public
as $fn$
declare
  t crm_transfers; o jsonb; x jsonb; p crm_passes; l crm_locker_assignments; pay crm_payments;
  d date := (now() at time zone 'Asia/Seoul')::date; st text; gone boolean := false;
begin
  select * into t from crm_transfers where id = (j->>'id')::uuid for update;
  if not found then raise exception 'TR_NONE'; end if;
  if t.undone_at is not null then raise exception 'TR_DONE'; end if;
  if t.from_member is null or t.to_member is null then raise exception 'TR_MEMBER'; end if;
  perform 1 from crm_members where id in (t.from_member, t.to_member) order by id for update;

  -- 받은 분 쪽: 그대로 있으면 지운다. 그 뒤에 홀딩·연장·수업·재양도로 바뀌었으면 멈춘다
  for x in select * from jsonb_array_elements(t.ops->'pass_new') loop
    select * into p from crm_passes where id = (x->>'id')::uuid for update;
    if not found then continue; end if;
    if p.member_id <> t.to_member or p.ends_on is distinct from (x->>'ends_on')::date or p.starts_on is distinct from (x->>'starts_on')::date
       or p.remaining_count is distinct from (x->>'remaining_count')::int or p.status not in ('예정', '사용 중', '만료')
       or exists (select 1 from crm_holds h where h.pass_id = p.id) or exists (select 1 from crm_payments q where q.pass_id = p.id)
    then raise exception 'TR_EDITED'; end if;
    delete from crm_passes where id = p.id;
  end loop;
  for x in select * from jsonb_array_elements(t.ops->'lock_new') loop
    select * into l from crm_locker_assignments where id = (x->>'id')::uuid for update;
    if not found then continue; end if;
    if l.member_id <> t.to_member or l.locker_no <> (x->>'locker_no')::int or l.ends_on is distinct from (x->>'ends_on')::date or l.status not in ('예정', '사용 중', '만료')
    then raise exception 'TR_EDITED'; end if;
    delete from crm_locker_assignments where id = l.id;
  end loop;

  -- 주는 분 쪽: 양도 전 값으로
  for o in select * from jsonb_array_elements(t.ops->'pass') loop
    select * into p from crm_passes where id = (o->>'id')::uuid for update;
    if not found or p.member_id <> t.from_member or p.status is distinct from o->'set'->>'status' or p.ends_on is distinct from (o->'set'->>'ends_on')::date
       or p.remaining_count is distinct from (o->'set'->>'remaining_count')::int
    then raise exception 'TR_EDITED'; end if;
    st := o->'was'->>'status';
    if st = '예정' and (o->'was'->>'starts_on')::date <= d then st := '사용 중'; end if;
    if st = '사용 중' and (o->'was'->>'ends_on')::date < d then st := '만료'; end if;
    update crm_passes set status = st, ends_on = (o->'was'->>'ends_on')::date, remaining_count = (o->'was'->>'remaining_count')::int where id = p.id;
  end loop;
  for o in select * from jsonb_array_elements(t.ops->'lock') loop
    select * into l from crm_locker_assignments where id = (o->>'id')::uuid for update;
    if not found or l.member_id <> t.from_member or l.status is distinct from o->'set'->>'status' then raise exception 'TR_EDITED'; end if;
    if exists (select 1 from crm_locker_assignments a where a.locker_no = l.locker_no and a.id <> l.id and a.member_id <> t.from_member and a.status in ('사용 중', '예정', '홀딩')
      and (a.ends_on is null or a.ends_on >= d) and (a.starts_on is null or a.starts_on <= (o->'was'->>'ends_on')::date))
    then raise exception 'TR_LOCKER'; end if;
    st := o->'was'->>'status';
    if st = '예정' and (o->'was'->>'starts_on')::date <= d then st := '사용 중'; end if;
    if st = '사용 중' and (o->'was'->>'ends_on')::date < d then st := '만료'; end if;
    update crm_locker_assignments set status = st, ends_on = (o->'was'->>'ends_on')::date where id = l.id;
  end loop;

  if t.payment_id is not null then
    select * into pay from crm_payments where id = t.payment_id for update;
    if found then
      delete from crm_payments where id = pay.id;
      update crm_members set lifetime_paid = greatest(0, coalesce(lifetime_paid, 0) - pay.amount) where id = pay.member_id;
    end if;
  end if;

  update crm_transfers set undone_at = now(), undone_by = j->>'staff' where id = t.id;
  -- 양도하면서 새로 넣은 회원이고 다른 기록이 없으면 회원도 지운다
  if t.new_member and not exists (select 1 from crm_passes where member_id = t.to_member) and not exists (select 1 from crm_payments where member_id = t.to_member)
     and not exists (select 1 from crm_attendance where member_id = t.to_member) and not exists (select 1 from crm_locker_assignments where member_id = t.to_member)
     and not exists (select 1 from crm_events where member_id = t.to_member and kind <> '양도') then
    delete from crm_members where id = t.to_member; gone := true;
  end if;
  insert into crm_events(member_id, kind, body, staff_name) values (t.from_member, '양도', t.to_name || '님께 한 양도를 취소했어요 · 이용권을 양도 전으로 되돌림', j->>'staff');
  if not gone then
    insert into crm_events(member_id, kind, body, staff_name) values (t.to_member, '양도', t.from_name || '님께 받은 양도를 취소했어요', j->>'staff');
  end if;
  return jsonb_build_object('ok', true, 'from', t.from_member, 'to', case when gone then null else t.to_member end, 'gone', gone);
end
$fn$;

revoke all on function public.crm_transfer_run(jsonb) from public, anon, authenticated;
revoke all on function public.crm_transfer_undo(jsonb) from public, anon, authenticated;
grant execute on function public.crm_transfer_run(jsonb) to service_role;
grant execute on function public.crm_transfer_undo(jsonb) to service_role;
