// 설정(config.yaml의 notify)과 비밀(secrets.yaml)로 알림 채널을 만든다.
import { loadSecrets } from '../core/secrets.ts';
import type { Runtime } from '../runtime.ts';
import { DesktopChannel } from './desktop.ts';
import { NotifyHub, type Channel } from './hub.ts';
import { SlackChannel } from './slack.ts';
import { TelegramChannel } from './telegram.ts';

export function buildNotifyHub(o: { rt: Runtime; token: string; log: (m: string) => void; extra?: Channel[] }): NotifyHub {
  const { rt, token, log } = o;
  const hub = new NotifyHub(log, Number(process.env.NEWAI_REMIND_MS) || undefined);
  const n = rt.config.notify;
  if (n.desktop && !process.env.NEWAI_NO_DESKTOP_NOTIFY && !process.env.NODE_TEST_CONTEXT) hub.add(new DesktopChannel());
  if (n.telegram || n.slack) {
    try {
      const { secrets, warnings } = loadSecrets(rt.L.secrets);
      for (const w of warnings) log(w);
      if (n.telegram) {
        if (!secrets.telegram) log('notify.telegram이 켜져 있지만 secrets.yaml에 telegram 항목이 없습니다.');
        else hub.add(new TelegramChannel({ token: secrets.telegram.bot_token, chatIds: secrets.telegram.chat_ids, apiBase: secrets.telegram.api_base, engine: rt.engine, secret: token, log }));
      }
      if (n.slack) {
        if (!secrets.slack) log('notify.slack이 켜져 있지만 secrets.yaml에 slack 항목이 없습니다.');
        else hub.add(new SlackChannel({ appToken: secrets.slack.app_token, botToken: secrets.slack.bot_token, channel: secrets.slack.channel, allowedUsers: secrets.slack.allowed_users, apiBase: secrets.slack.api_base, engine: rt.engine, secret: token, log }));
      }
    } catch (e) { log(`알림 설정을 읽지 못했습니다: ${(e as Error).message}`); }
  }
  for (const c of o.extra ?? []) hub.add(c);
  return hub;
}
