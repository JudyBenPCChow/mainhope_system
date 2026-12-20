-- 逢星期五香港 14:13、14:23、14:43 觸發週末課室日視圖。
-- 14:23、14:43 只補寄；同一星期五已寄出則跳過。
-- 只卸下本報告的同名工作，不碰其他自動信。

do $$
declare
  r record;
begin
  for r in
    select jobid from cron.job
    where jobname like 'scheduled-email-weekend-day-view-%'
  loop
    perform cron.unschedule(r.jobid);
  end loop;
end;
$$;

select cron.schedule(
  'scheduled-email-weekend-day-view-1413',
  '13 6 * * 5',
  $$select public.enqueue_scheduled_email_http(
      'weekend-classroom-day-view',
      jsonb_build_object(
        'send_day', to_char((timezone('Asia/Hong_Kong', now()))::date, 'YYYY-MM-DD'),
        'scheduled', true
      )
    )$$
);

select cron.schedule(
  'scheduled-email-weekend-day-view-1423',
  '23 6 * * 5',
  $$select public.enqueue_scheduled_email_http(
      'weekend-classroom-day-view',
      jsonb_build_object(
        'send_day', to_char((timezone('Asia/Hong_Kong', now()))::date, 'YYYY-MM-DD'),
        'scheduled', true
      )
    )$$
);

select cron.schedule(
  'scheduled-email-weekend-day-view-1443',
  '43 6 * * 5',
  $$select public.enqueue_scheduled_email_http(
      'weekend-classroom-day-view',
      jsonb_build_object(
        'send_day', to_char((timezone('Asia/Hong_Kong', now()))::date, 'YYYY-MM-DD'),
        'scheduled', true
      )
    )$$
);
