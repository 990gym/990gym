-- 990crm: 여러 개의 읽기 질문을 한 번에 처리 (서버 crm 함수 전용, 읽기만)
-- 되돌리기: drop function if exists public.crm_read_batch(json);
create or replace function public.crm_read_batch(q json)
returns json
language plpgsql
stable
set search_path = public
as $fn$
declare
  spec json; f json; o json;
  t text; cols text; m text; w text; ord text; lim text; sqltxt text;
  op text; col text; v json; vals text;
  res json; cnt bigint;
  out_arr json[] := '{}';
  lo bigint; hi bigint; n bigint;
begin
  if json_typeof(q) <> 'array' or json_array_length(q) > 200 then
    raise exception 'crm_read_batch: bad input';
  end if;
  for spec in select * from json_array_elements(q) loop
    t := spec->>'t';
    if t is null or not (t ~ '^crm_[a-z0-9_]+$' or t = 'subscribers') then
      raise exception 'crm_read_batch: table not allowed';
    end if;
    cols := coalesce(spec->>'c', '*');
    if cols <> '*' then
      if cols !~ '^[a-z_][a-z0-9_]*(,[a-z_][a-z0-9_]*)*$' then
        raise exception 'crm_read_batch: bad columns';
      end if;
      select string_agg(format('%I', c), ',' order by i) into cols
        from unnest(string_to_array(spec->>'c', ',')) with ordinality as x(c, i);
    end if;
    m := coalesce(spec->>'m', 'many');
    -- 조건
    w := '';
    for f in select * from json_array_elements(coalesce(spec->'f', '[]'::json)) loop
      op := f->>0; col := f->>1; v := f->2;
      if col !~ '^[a-z_][a-z0-9_]*$' then raise exception 'crm_read_batch: bad column'; end if;
      w := w || case when w = '' then ' where ' else ' and ' end;
      if op in ('eq','neq','gt','gte','lt','lte') then
        if json_typeof(v) not in ('string','number','boolean') then raise exception 'crm_read_batch: bad value'; end if;
        w := w || format('%I %s %L', col,
          case op when 'eq' then '=' when 'neq' then '<>' when 'gt' then '>' when 'gte' then '>=' when 'lt' then '<' else '<=' end,
          v#>>'{}');
      elsif op in ('like','ilike') then
        w := w || format('%I %s %L', col, case op when 'like' then 'like' else 'ilike' end, replace(v#>>'{}', '*', '%'));
      elsif op = 'in' then
        if json_typeof(v) <> 'array' then raise exception 'crm_read_batch: bad value'; end if;
        select string_agg(format('%L', x), ',') into vals from json_array_elements_text(v) as x;
        w := w || case when vals is null then 'false' else format('%I in (%s)', col, vals) end;
      elsif op in ('is','notis') then
        if v#>>'{}' is null or v#>>'{}' not in ('null','true','false') then
          raise exception 'crm_read_batch: bad is value';
        end if;
        w := w || format('%I %s %s', col, case op when 'is' then 'is' else 'is not' end, v#>>'{}');
      else
        raise exception 'crm_read_batch: op not allowed';
      end if;
    end loop;
    if m = 'head' then
      execute format('select count(*) from %I%s', t, w) into cnt;
      out_arr := out_arr || json_build_object('d', null, 'n', cnt);
      continue;
    end if;
    -- 순서
    ord := '';
    for o in select * from json_array_elements(coalesce(spec->'o', '[]'::json)) loop
      col := o->>0;
      if col !~ '^[a-z_][a-z0-9_]*$' then raise exception 'crm_read_batch: bad order'; end if;
      ord := ord || case when ord = '' then ' order by ' else ', ' end
        || format('%I %s', col, case when (o->>1)::boolean then 'asc' else 'desc' end)
        || case when o->>2 is null then '' when (o->>2)::boolean then ' nulls first' else ' nulls last' end;
    end loop;
    -- 개수 (서버 기본 한도 1000개와 똑같이)
    lo := 0; n := 1000;
    if spec->'r' is not null and json_typeof(spec->'r') = 'array' then
      lo := (spec->'r'->>0)::bigint; hi := (spec->'r'->>1)::bigint;
      n := least(hi - lo + 1, 1000);
    end if;
    if spec->>'l' is not null then
      n := least(n, (spec->>'l')::bigint);
    end if;
    if lo < 0 or n < 0 then raise exception 'crm_read_batch: bad range'; end if;
    lim := format(' limit %s offset %s', n, lo);
    sqltxt := format('select %s from %I%s%s%s', cols, t, w, ord, lim);
    execute format('select coalesce(json_agg(_t), ''[]''::json) from (%s) _t', sqltxt) into res;
    out_arr := out_arr || json_build_object('d', res, 'n', null);
  end loop;
  return array_to_json(out_arr);
end
$fn$;

revoke all on function public.crm_read_batch(json) from public;
revoke all on function public.crm_read_batch(json) from anon, authenticated;
grant execute on function public.crm_read_batch(json) to service_role;
