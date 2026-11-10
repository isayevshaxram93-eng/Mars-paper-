import type { BackupView } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';

const TONE: Record<BackupView['status'], string> = { running: 'wait', ok: 'ok', failed: 'bad' };
const VTONE: Record<BackupView['verifyStatus'], string> = { none: '', running: 'wait', ok: 'ok', failed: 'bad' };

/**
 * Резервные копии (№40, У9-23) — только владелец: автоматически каждые 6 часов и вручную, проверка
 * восстановления, вторая папка на другом диске или сервере, правило хранения (по умолчанию — не удалять).
 */
export function BackupsTab() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['backups'], queryFn: ({ signal }) => api.backups(signal), refetchInterval: 30_000 });
  const refresh = () => qc.invalidateQueries({ queryKey: ['backups'] });
  const make = useMutation({ mutationFn: () => api.makeBackup(), onSettled: refresh });
  const verify = useMutation({ mutationFn: (id: string) => api.verifyBackup(id), onSettled: refresh });
  const [mirrorDir, setMirrorDir] = useState('');
  const [keep, setKeep] = useState(0);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (q.data) {
      setMirrorDir(q.data.mirrorDir);
      setKeep(q.data.keep);
    }
  }, [q.data?.mirrorDir, q.data?.keep]);
  const save = useMutation({
    mutationFn: () => api.backupSettings({ mirrorDir, keep }),
    onSuccess: (v) => {
      qc.setQueryData(['backups'], v);
      setSaved(true);
    },
  });
  const o = q.data;
  const when = (iso: string) => formatDateTime(iso, i18n.language);
  return (
    <div className="cols side">
      <section className="panel" aria-labelledby="bk-title">
        <div className="ph">
          <h2 id="bk-title">{t('mg.bk.title')}</h2>
          <button type="button" className="btn primary sm" disabled={make.isPending} onClick={() => make.mutate()}>
            <Icon name="database" />
            {make.isPending ? t('mg.bk.running') : t('mg.bk.now')}
          </button>
        </div>
        {o && (
          <div className="pb">
            <p className="lead-in">{o.everyHours > 0 ? t('mg.bk.lead', { h: o.everyHours }) : t('mg.bk.leadOff')}</p>
            <p className="cl">{t('mg.bk.dir', { dir: o.dir })}</p>
            {o.nextAt && <p className="cl">{t('mg.bk.next', { at: when(o.nextAt) })}</p>}
          </div>
        )}
        {(q.error ?? make.error ?? verify.error) && (
          <div className="pb">
            <ErrorNote error={q.error ?? make.error ?? verify.error} />
          </div>
        )}
        {o && o.items.length === 0 && <p className="pb muted">{t('mg.bk.none')}</p>}
        <ul className="items pad">
          {o?.items.map((b) => (
            <li key={b.id} className="item wrap">
              <div className="item-main">
                <b>
                  {when(b.startedAt)} · {t(`mg.bk.kind.${b.kind}`)}
                  {b.bytes ? ` · ${t('mg.bk.size', { mb: (b.bytes / 1_048_576).toFixed(1) })}` : ''}
                </b>
                <span className="cl">
                  {[b.file, b.by].filter(Boolean).join(' · ')}
                  {b.sha256 && ` · SHA-256 ${b.sha256.slice(0, 12)}…`}
                </span>
                {b.error && <span className="cl err-text">{b.error}</span>}
                {b.mirrorStatus !== 'none' && (
                  <span className={b.mirrorStatus === 'ok' ? 'cl' : 'cl err-text'}>
                    {t(`mg.bk.mirror.${b.mirrorStatus}`)}
                    {b.mirrorPath ? `: ${b.mirrorPath}` : ''}
                    {b.mirrorError ? ` — ${b.mirrorError}` : ''}
                  </span>
                )}
                {b.verifyError && <span className="cl err-text">{b.verifyError}</span>}
              </div>
              <div className="row-btns">
                <span className={`badge ${TONE[b.status]}`}>
                  <i aria-hidden="true" />
                  {t(`mg.bk.status.${b.status}`)}
                </span>
                {b.status === 'ok' && (
                  <span className={`badge ${VTONE[b.verifyStatus]}`}>
                    <i aria-hidden="true" />
                    {t(`mg.bk.verify.${b.verifyStatus}`)}
                  </span>
                )}
              </div>
              {b.status === 'ok' && b.file && b.verifyStatus !== 'running' && (
                <div className="item-full row-btns">
                  <button type="button" className="btn quiet sm" disabled={verify.isPending} onClick={() => verify.mutate(b.id)}>
                    {t('mg.bk.verifyAgain')}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
      <div className="side-col">
        <section className="panel" aria-labelledby="bk-set">
          <div className="ph">
            <h2 id="bk-set">{t('mg.bk.settings')}</h2>
          </div>
          <form
            className="pb form"
            onSubmit={(e) => {
              e.preventDefault();
              setSaved(false);
              save.mutate();
            }}
          >
            <Field label={t('mg.bk.mirrorDir')} hint={t('mg.bk.mirrorHint')}>
              {(id, by) => (
                <div className="inp">
                  <input id={id} aria-describedby={by} maxLength={400} value={mirrorDir} onChange={(e) => setMirrorDir(e.target.value)} />
                </div>
              )}
            </Field>
            <Field label={t('mg.bk.keep')} hint={t('mg.bk.keepHint')}>
              {(id, by) => (
                <div className="inp">
                  <input id={id} aria-describedby={by} inputMode="numeric" value={String(keep)} onChange={(e) => setKeep(Math.min(1000, Number(e.target.value.replace(/\D/g, '') || 0)))} />
                </div>
              )}
            </Field>
            <div className="row-btns">
              <button type="submit" className="btn" disabled={save.isPending}>
                {t('mg.bk.save')}
              </button>
              {saved && (
                <span className="ok-note" role="status">
                  <Icon name="check" />
                  {t('mg.bk.saved')}
                </span>
              )}
            </div>
            <ErrorNote error={save.error} />
            <p className="note info">
              <Icon name="info" />
              <span>{t('mg.bk.restore')}</span>
            </p>
          </form>
        </section>
      </div>
    </div>
  );
}
