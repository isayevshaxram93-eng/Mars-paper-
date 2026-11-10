import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../icons';

type Mode = 'prices' | 'stock' | 'units';

/** Прайс-лист Excel и PDF (№95–97, R-171, R-172): только цены, с остатками или с весом каждого рулона. */
export function PriceListButtons() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<Mode>('prices');
  const url = (format: 'xlsx' | 'pdf') => `/api/price-list?mode=${mode}&format=${format}`;
  return (
    <div className="pl-box" role="group" aria-label={t('mg.pl.title')}>
      <div className="seg-ctl" role="group" aria-label={t('mg.pl.title')}>
        {(['prices', 'stock', 'units'] as const).map((m) => (
          <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
            {t(`mg.pl.modes.${m}`)}
          </button>
        ))}
      </div>
      <a className="btn" href={url('xlsx')}>
        <Icon name="download" />
        {t('mg.rep.excel')}
      </a>
      <a className="btn" href={url('pdf')}>
        <Icon name="download" />
        {t('mg.rep.pdf')}
      </a>
    </div>
  );
}
