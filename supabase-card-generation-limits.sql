-- Quote giornaliere per la generazione di card AI.
--
-- Limite normale: 5 card per utente e per giorno solare Europe/Rome.
-- Per cambiare il limite di un utente basta una riga in
-- card_generation_limits: nessuna modifica al worker o al frontend.
--
-- Esempio (da SQL Editor Supabase):
--
--   insert into public.card_generation_limits (user_id, daily_limit, note)
--   select id, 20, 'Beta tester'
--   from auth.users
--   where email = 'persona@example.com'
--   on conflict (user_id) do update
--     set daily_limit = excluded.daily_limit,
--         note = excluded.note,
--         updated_at = now();
--
-- Per tornare al limite normale:
--
--   delete from public.card_generation_limits where user_id = '<uuid>';
--
-- daily_limit = 0 blocca le generazioni per quell'utente.

create table if not exists public.card_generation_limits (
  user_id uuid primary key references auth.users(id) on delete cascade,
  daily_limit integer not null check (daily_limit >= 0),
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.card_generation_limits enable row level security;

-- Nessuna policy per anon/authenticated: i limiti non sono modificabili
-- dall'app. Si amministrano dal SQL Editor o con service_role.
revoke all on table public.card_generation_limits from anon, authenticated;
grant select, insert, update, delete
  on table public.card_generation_limits to service_role;

-- Una riga per ogni richiesta che ha superato il controllo di quota.
-- La chiave (user_id, request_id) rende idempotenti i retry.
create table if not exists public.card_generation_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, request_id)
);

create index if not exists card_generation_usage_user_created_idx
  on public.card_generation_usage (user_id, created_at desc);

alter table public.card_generation_usage enable row level security;
revoke all on table public.card_generation_usage from anon, authenticated;
grant select, insert, update, delete
  on table public.card_generation_usage to service_role;

-- Prenota atomicamente una generazione per l'utente del JWT corrente.
-- Va chiamata dal worker PRIMA di avviare il job AI.
--
-- Risposta:
--   allowed   true se il job può partire (o se requestId era già prenotato)
--   duplicate true se requestId era già stato prenotato
--   limit     limite effettivo dell'utente
--   used      prenotazioni odierne, inclusa quella appena creata
--   remaining generazioni ancora disponibili oggi
--   resetAt   prossima mezzanotte Europe/Rome
create or replace function public.reserve_card_generation(
  p_request_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_request_id text := btrim(coalesce(p_request_id, ''));
  v_limit integer;
  v_used integer := 0;
  v_now timestamptz;
  v_day_start timestamptz;
  v_reset_at timestamptz;
  v_existing public.card_generation_usage%rowtype;
begin
  if v_user_id is null then
    raise exception 'Autenticazione richiesta' using errcode = '28000';
  end if;

  if v_request_id !~ '^[A-Za-z0-9._-]{1,100}$' then
    raise exception 'request_id non valido' using errcode = '22023';
  end if;

  -- Serializza le richieste dello stesso utente: senza questo lock due job
  -- simultanei potrebbero superare entrambi il limite quando resta uno slot.
  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));

  -- clock_timestamp() viene letto dopo il lock: una richiesta a cavallo della
  -- mezzanotte usa la giornata in cui ottiene davvero lo slot.
  v_now := clock_timestamp();
  v_day_start :=
    date_trunc('day', v_now at time zone 'Europe/Rome')
    at time zone 'Europe/Rome';
  v_reset_at :=
    (date_trunc('day', v_now at time zone 'Europe/Rome') + interval '1 day')
    at time zone 'Europe/Rome';

  -- Override personale; in assenza di riga il limite è 5.
  select coalesce(
    (
      select daily_limit
      from public.card_generation_limits
      where user_id = v_user_id
    ),
    5
  ) into v_limit;

  -- Retry della stessa richiesta: non consuma un nuovo slot.
  select * into v_existing
  from public.card_generation_usage
  where user_id = v_user_id
    and request_id = v_request_id;

  if found then
    select count(*)::integer into v_used
    from public.card_generation_usage
    where user_id = v_user_id
      and created_at >= v_day_start;

    -- Una chiave di idempotenza vale solo per la giornata in cui è nata:
    -- riusarne una vecchia non deve regalare una generazione.
    if v_existing.created_at < v_day_start then
      return jsonb_build_object(
        'allowed', false,
        'duplicate', true,
        'reason', 'request_id_expired',
        'limit', v_limit,
        'used', v_used,
        'remaining', greatest(v_limit - v_used, 0),
        'resetAt', v_reset_at
      );
    end if;

    return jsonb_build_object(
      'allowed', true,
      'duplicate', true,
      'limit', v_limit,
      'used', v_used,
      'remaining', greatest(v_limit - v_used, 0),
      'resetAt', v_reset_at
    );
  end if;

  select count(*)::integer into v_used
  from public.card_generation_usage
  where user_id = v_user_id
    and created_at >= v_day_start;

  if v_used >= v_limit then
    return jsonb_build_object(
      'allowed', false,
      'duplicate', false,
      'limit', v_limit,
      'used', v_used,
      'remaining', 0,
      'resetAt', v_reset_at
    );
  end if;

  insert into public.card_generation_usage (user_id, request_id, created_at)
  values (v_user_id, v_request_id, v_now);

  v_used := v_used + 1;

  return jsonb_build_object(
    'allowed', true,
    'duplicate', false,
    'limit', v_limit,
    'used', v_used,
    'remaining', greatest(v_limit - v_used, 0),
    'resetAt', v_reset_at
  );
end;
$$;

revoke all on function public.reserve_card_generation(text) from public;
revoke all on function public.reserve_card_generation(text) from anon;
grant execute on function public.reserve_card_generation(text)
  to authenticated;

-- Legge la quota senza consumarla, per mostrarla nella modale dell'app.
create or replace function public.get_card_generation_quota()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_limit integer;
  v_used integer := 0;
  v_now timestamptz;
  v_day_start timestamptz;
  v_reset_at timestamptz;
begin
  if v_user_id is null then
    raise exception 'Autenticazione richiesta' using errcode = '28000';
  end if;

  v_now := clock_timestamp();
  v_day_start :=
    date_trunc('day', v_now at time zone 'Europe/Rome')
    at time zone 'Europe/Rome';
  v_reset_at :=
    (date_trunc('day', v_now at time zone 'Europe/Rome') + interval '1 day')
    at time zone 'Europe/Rome';

  select coalesce(
    (
      select daily_limit
      from public.card_generation_limits
      where user_id = v_user_id
    ),
    5
  ) into v_limit;

  select count(*)::integer into v_used
  from public.card_generation_usage
  where user_id = v_user_id
    and created_at >= v_day_start;

  return jsonb_build_object(
    'limit', v_limit,
    'used', v_used,
    'remaining', greatest(v_limit - v_used, 0),
    'resetAt', v_reset_at
  );
end;
$$;

revoke all on function public.get_card_generation_quota() from public;
revoke all on function public.get_card_generation_quota() from anon;
grant execute on function public.get_card_generation_quota()
  to authenticated;

-- Verifica rapida dei limiti personalizzati:
--
-- select u.email, l.daily_limit, l.note, l.updated_at
-- from public.card_generation_limits l
-- join auth.users u on u.id = l.user_id
-- order by u.email;