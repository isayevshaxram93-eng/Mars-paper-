import type { ApprovalState, OrderStatus } from '@mars/shared';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../icons';

/** Сумма в сумах: разряды через неразрывный пробел (DESIGN.md, The Tabular Rule). */
export function fmtSum(n: number): string {
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(n);
}

/** Вес «741.520» → «741,52»; «755.0» → «755». */
export function fmtWeight(kg: string | number, digits = 3): string {
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits }).format(Number(kg));
}

export const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

/** Число и единица мельче и светлее (DESIGN.md). */
export function Money({ value, approx }: { value: number; approx?: boolean }) {
  const { t } = useTranslation();
  return (
    <span className="money nowrap">
      {approx ? '≈ ' : ''}
      {fmtSum(value)}
      <span className="unit">{t('orders.sum')}</span>
    </span>
  );
}

// «Выдан» больше не присваивается: полная выдача сразу закрывает заказ (У9-8).
const STEPS: OrderStatus[] = ['placed', 'in_workshop', 'ready', 'partially_issued', 'closed'];

/** Дорожка статуса (DESIGN.md, Status Track): пройденные шаги — бордовым. */
export function StatusTrack({ status }: { status: OrderStatus }) {
  const { t } = useTranslation();
  const cancelled = status === 'cancelled' || status === 'cancelling';
  // «Закрывается» (docs/27) — ещё на шаге «Частично выдан».
  const at = STEPS.indexOf(status === 'issued' ? 'closed' : status === 'closing' ? 'partially_issued' : status);
  return (
    <div className={`track${cancelled ? ' off' : ''}`}>
      <div className="track-bar" aria-hidden="true">
        {STEPS.map((s, i) => (
          <i key={s} className={!cancelled && i <= at ? 'on' : undefined} />
        ))}
      </div>
      <span className="track-word">{t(`orders.status.${status}`)}</span>
    </div>
  );
}

/** Отметки заказа словами и цветом: срочно, согласование, просроченный резерв, нехватка. */
export function OrderFlags({ urgent, approval, expired, shortage }: { urgent: boolean; approval: ApprovalState; expired: boolean; shortage: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      {urgent && (
        <span className="badge urgent">
          <i aria-hidden="true" />
          {t('orders.urgent')}
        </span>
      )}
      {approval === 'pending' && (
        <span className="badge warn">
          <Icon name="clock" />
          {t('orders.approval.pending')}
        </span>
      )}
      {approval === 'rejected' && (
        <span className="badge bad">
          <i aria-hidden="true" />
          {t('orders.approval.rejected')}
        </span>
      )}
      {expired && (
        <span className="badge bad">
          <Icon name="clock" />
          {t('orders.reserve.expiredShort')}
        </span>
      )}
      {shortage && (
        <span className="badge bad">
          <Icon name="alert" />
          {t('orders.shortageShort')}
        </span>
      )}
    </>
  );
}
