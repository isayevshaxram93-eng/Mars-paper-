import type {
  AccessDecision,
  AccessGrant,
  AccessRequest,
  ApiErrorBody,
  CorrectionView,
  CutterView,
  LineKind,
  OrderRow,
  OrdersAttention,
  OrderView,
  ReceiptView,
  ReservationView,
  StockRow,
  UnitDetails,
  UnitState,
  CatalogProduct,
  CatalogRefs,
  Category,
  MassChangeRow,
  PriceHistoryEntry,
  PriceTerms,
  CutPriceTerms,
  CallResult,
  ClientCard,
  ClientRow,
  ClientsSummary,
  ContactRole,
  DuplicateMatch,
  GrantScope,
  ManagerRef,
  AuditEntry,
  ErrorCode,
  HealthReport,
  Locale,
  Me,
  Role,
  StaffMember,
  FactResult,
  SheetBatchView,
  CorrectionKind,
  ClientFinance,
  ClientMoneyRow,
  DayPayments,
  FinanceAttention,
  PaymentMethod,
  PaymentResult,
  AppSettingsView,
  PublicSettings,
  DelegationView,
  DocsAttention,
  ReturnKind,
  WaybillCreated,
  WaybillRow,
  WaybillView,
  InvoiceRow,
  InvoiceView,
  InvoiceCreated,
  CancelPreview,
  ReportKind,
  ReportView,
  DebtorRow,
  ReminderDraft,
  ReminderView,
  BackupView,
  BackupsOverview,
} from '@mars/shared';

/** Ошибка сервера с кодом — по коду интерфейс показывает текст на языке сотрудника. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | 'NETWORK',
    readonly body: Partial<ApiErrorBody> = {},
  ) {
    super(body.message ?? code);
  }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      signal,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        // Сервер принимает изменяющие запросы только с этим заголовком (защита от подделки запроса).
        ...(method !== 'GET' ? { 'X-Mars-Request': '1' } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK');
  }
  if (res.status === 204) return undefined as T;
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const b = data as Partial<ApiErrorBody>;
    // Ответ без кода от прокси или упавшего сервера — это сбой связи, а не ошибка в данных.
    throw new ApiError(res.status, b.code ?? (res.status >= 500 ? 'NETWORK' : 'BAD_REQUEST'), b);
  }
  return data as T;
}

/** Запрос состояния сервера и базы. 503 — сервер жив, но база не отвечает. */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthReport> {
  const res = await fetch('/api/health', { signal, headers: { Accept: 'application/json' } });
  if (res.ok || res.status === 503) return (await res.json()) as HealthReport;
  throw new Error(`HTTP ${res.status}`);
}

export const api = {
  /** Текущий сотрудник или null, если вход не выполнен. */
  me: async (signal?: AbortSignal): Promise<Me | null> => {
    try {
      return await call<Me>('GET', '/auth/me', undefined, signal);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return null;
      throw err;
    }
  },
  login: (login: string, password: string) => call<Me>('POST', '/auth/login', { login, password }),
  logout: () => call<void>('POST', '/auth/logout'),
  changePassword: (currentPassword: string, newPassword: string) =>
    call<Me>('POST', '/auth/password', { currentPassword, newPassword }),
  setLocale: (locale: Locale) => call<Me>('PUT', '/auth/locale', { locale }),
  revokeOtherSessions: () => call<{ ended: number }>('POST', '/auth/sessions/revoke-others'),

  staff: (signal?: AbortSignal) => call<StaffMember[]>('GET', '/staff', undefined, signal),
  createStaff: (body: {
    login: string;
    fullName: string;
    phone: string | null;
    role: Role;
    staffAdmin: boolean;
    locale: Locale;
    confirmPassword: string;
  }) => call<{ member: StaffMember; temporaryPassword: string }>('POST', '/staff', body),
  updateStaff: (
    id: string,
    body: { fullName?: string; phone?: string | null; role?: Role; staffAdmin?: boolean; confirmPassword: string },
  ) => call<StaffMember>('PATCH', `/staff/${id}`, body),
  setStaffBlocked: (id: string, blocked: boolean, confirmPassword: string, reason?: string) =>
    call<StaffMember>('POST', `/staff/${id}/status`, { blocked, confirmPassword, reason: reason || undefined }),
  resetStaffPassword: (id: string, confirmPassword: string) =>
    call<{ member: StaffMember; temporaryPassword: string }>('POST', `/staff/${id}/reset-password`, {
      confirmPassword,
    }),

  audit: (before?: string, signal?: AbortSignal) =>
    call<AuditEntry[]>('GET', `/audit?limit=50${before ? `&before=${before}` : ''}`, undefined, signal),

  // ---------- Клиенты ----------
  clients: (params: { q?: string; view?: string; inactive?: number; managerId?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return call<{ rows: ClientRow[]; truncated: boolean }>('GET', `/clients?${qs}`, undefined, signal);
  },
  clientsSummary: (signal?: AbortSignal) => call<ClientsSummary>('GET', '/clients/summary', undefined, signal),
  clientManagers: (signal?: AbortSignal) => call<ManagerRef[]>('GET', '/clients/managers', undefined, signal),
  client: (id: string, signal?: AbortSignal) => call<ClientCard>('GET', `/clients/${id}`, undefined, signal),
  checkDuplicates: (body: { name?: string; phone?: string; inn?: string; excludeId?: string }) =>
    call<DuplicateMatch[]>('POST', '/clients/check-duplicates', body),
  createClient: (body: ClientFields & { managerId?: string | null; acceptNameMatch?: boolean }) =>
    call<{ id: string; status: 'pending' | 'active' }>('POST', '/clients', body),
  updateClient: (id: string, body: ClientFields & { version: number; acceptNameMatch?: boolean }) => call<void>('PATCH', `/clients/${id}`, body),
  confirmClient: (id: string, managerId: string) => call<void>('POST', `/clients/${id}/confirm`, { managerId }),
  rejectClient: (id: string, reason: string) => call<void>('POST', `/clients/${id}/reject`, { reason }),
  transferClients: (clientIds: string[], toManagerId: string, reason?: string) =>
    call<{ moved: number }>('POST', '/clients/transfer', { clientIds, toManagerId, reason: reason || null }),
  requestClientAccess: (id: string, comment?: string) =>
    call<void>('POST', `/clients/${id}/access-request`, { comment: comment || null }),
  addBranch: (id: string, body: { name: string; address: string | null }) =>
    call<{ id: string }>('POST', `/clients/${id}/branches`, body),
  updateBranch: (id: string, bid: string, body: { name: string; address: string | null }) =>
    call<void>('PATCH', `/clients/${id}/branches/${bid}`, body),
  setBranchManager: (id: string, bid: string, managerId: string | null) =>
    call<void>('PUT', `/clients/${id}/branches/${bid}/manager`, { managerId }),
  archiveBranch: (id: string, bid: string) => call<void>('POST', `/clients/${id}/branches/${bid}/archive`),
  addContact: (id: string, body: ContactFields) => call<{ id: string }>('POST', `/clients/${id}/contacts`, body),
  updateContact: (id: string, cid: string, body: ContactFields) => call<void>('PATCH', `/clients/${id}/contacts/${cid}`, body),
  removeContact: (id: string, cid: string) => call<void>('DELETE', `/clients/${id}/contacts/${cid}`),
  addDriver: (id: string, body: DriverFields) => call<{ id: string }>('POST', `/clients/${id}/drivers`, body),
  updateDriver: (id: string, did: string, body: DriverFields) => call<void>('PATCH', `/clients/${id}/drivers/${did}`, body),
  removeDriver: (id: string, did: string) => call<void>('DELETE', `/clients/${id}/drivers/${did}`),
  logCall: (id: string, body: { result: CallResult; comment: string | null; nextContactDate: string | null }) =>
    call<void>('POST', `/clients/${id}/calls`, body),

  accessRequests: (signal?: AbortSignal) => call<AccessRequest[]>('GET', '/client-access/requests', undefined, signal),
  decideAccess: (id: string, decision: AccessDecision, comment?: string) =>
    call<void>('POST', `/client-access/requests/${id}/decide`, { decision, comment: comment || null }),
  accessGrants: (signal?: AbortSignal) => call<AccessGrant[]>('GET', '/client-access/grants', undefined, signal),
  grantAccess: (body: { managerId: string; scope: GrantScope; targetManagerId?: string | null; clientId?: string | null; canEdit: boolean }) =>
    call<{ id: string }>('POST', '/client-access/grants', body),
  revokeAccess: (id: string) => call<void>('POST', `/client-access/grants/${id}/revoke`),

  // ---------- Каталог и цены ----------
  catalog: (category: Category, includeInactive: boolean, signal?: AbortSignal) =>
    call<CatalogProduct[]>('GET', `/catalog?category=${category}&inactive=${includeInactive ? 1 : 0}`, undefined, signal),
  catalogRefs: (signal?: AbortSignal) => call<CatalogRefs>('GET', '/catalog/refs', undefined, signal),
  priceHistory: (productId: string, signal?: AbortSignal) =>
    call<PriceHistoryEntry[]>('GET', `/catalog/${productId}/history`, undefined, signal),
  createProduct: (body: {
    category: Category;
    manufacturerId: string | null;
    manufacturerName: string | null;
    typeId: string | null;
    typeName: string | null;
    densityGsm: number | null;
  }) => call<{ id: string }>('POST', '/catalog/products', body),
  setProductActive: (id: string, active: boolean) => call<void>('PUT', `/catalog/products/${id}/active`, { active }),
  addFormat: (id: string, body: { widthCm: string; lengthCm: string | null; sheetsPerPack: number | null }) =>
    call<{ id: string }>('POST', `/catalog/products/${id}/formats`, body),
  setFormatActive: (id: string, fid: string, active: boolean) =>
    call<void>('PUT', `/catalog/products/${id}/formats/${fid}/active`, { active }),
  setPrice: (
    id: string,
    body: PriceTerms & { formatId: string | null; expectedEntryId: string | null; reason: string | null; cut?: CutPriceTerms | null },
  ) => call<{ entryId: string }>('POST', `/catalog/products/${id}/prices`, body),
  massPreview: (body: MassChangeBody) => call<MassChangeRow[]>('POST', '/catalog/mass-change/preview', body),
  massApply: (body: MassChangeBody & { expected: Record<string, string> }) =>
    call<{ changed: number }>('POST', '/catalog/mass-change/apply', body),

  // ---------- Склад ----------
  stock: (category: Category, signal?: AbortSignal) => call<StockRow[]>('GET', `/stock?category=${category}`, undefined, signal),
  unit: (id: string, signal?: AbortSignal) => call<UnitDetails>('GET', `/stock/units/${id}`, undefined, signal),
  findUnit: (q: string, signal?: AbortSignal) =>
    call<Array<{ id: string; number: string; label: string; currentKg: string; state: UnitState }>>(
      'GET',
      `/stock/units/find?q=${encodeURIComponent(q)}`,
      undefined,
      signal,
    ),
  receipts: (status: 'awaiting' | 'done', signal?: AbortSignal) =>
    call<ReceiptView[]>('GET', `/stock/receipts?status=${status}`, undefined, signal),
  createReceipt: (body: {
    note: string | null;
    idempotencyKey: string;
    groups: Array<{ productId: string; formatId: string; costPerKgUsd: string | null; units: Array<{ weightKg: string; factoryNumber: string | null }> }>;
  }) => call<{ id: string }>('POST', '/stock/receipts', body),
  cancelReceipt: (id: string) => call<void>('POST', `/stock/receipts/${id}/cancel`),
  confirmReceipt: (id: string, lines: Array<{ unitId: string; actualKg: string | null }>) =>
    call<void>('POST', `/stock/receipts/${id}/confirm`, { lines }),
  cutter: (signal?: AbortSignal) => call<CutterView>('GET', '/stock/cutter', undefined, signal),
  takeRoll: (id: string, lineIds: string[]) => call<void>('POST', `/stock/cutter/${id}/take`, { lineIds }),
  returnRemainder: (id: string, remainderKg: string) =>
    call<{ usedKg: string; extraKg: string }>('POST', `/stock/cutter/${id}/remainder`, { remainderKg }),
  reservations: (signal?: AbortSignal) => call<ReservationView[]>('GET', '/stock/reservations', undefined, signal),
  issueReservation: (id: string) => call<void>('POST', `/stock/reservations/${id}/issue`),
  extendReservation: (id: string, expiresAt: string) => call<void>('POST', `/stock/reservations/${id}/extend`, { expiresAt }),
  cancelReservation: (id: string, reason: string) => call<void>('POST', `/stock/reservations/${id}/cancel`, { reason }),
  // ---------- Заказы (Шаг 6) ----------
  orders: (params: { tab: OrdersTab; q?: string; clientId?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ tab: params.tab, ...(params.q ? { q: params.q } : {}), ...(params.clientId ? { clientId: params.clientId } : {}) });
    return call<OrderRow[]>('GET', `/orders?${qs}`, undefined, signal);
  },
  order: (id: string, signal?: AbortSignal) => call<OrderView>('GET', `/orders/${id}`, undefined, signal),
  ordersAttention: (signal?: AbortSignal) => call<OrdersAttention>('GET', '/orders/attention', undefined, signal),
  createOrder: (body: OrderBody & { clientId: string; idempotencyKey: string }) => call<{ id: string }>('POST', '/orders', body),
  updateOrder: (id: string, body: OrderBody & { version: number }) => call<void>('PUT', `/orders/${id}`, body),
  cancelOrder: (id: string, reason: string) => call<void>('POST', `/orders/${id}/cancel`, { reason }),
  finishCancel: (id: string) => call<void>('POST', `/orders/${id}/cancel/finish`),
  toWorkshop: (id: string) => call<void>('POST', `/orders/${id}/workshop`),
  fromWorkshop: (id: string) => call<void>('POST', `/orders/${id}/workshop/return`),
  reportFact: (id: string, lineId: string, actualKg: string, actualSheets: number, reason?: string) =>
    call<FactResult>('POST', `/orders/${id}/lines/${lineId}/fact`, { actualKg, actualSheets, ...(reason ? { reason } : {}) }),
  rollReport: (id: string, lineId: string, units: Array<{ unitId: string; remainderKg: string | null }>, reason?: string) =>
    call<{ usedKg: string }>('POST', `/orders/${id}/lines/${lineId}/roll-report`, { units, ...(reason ? { reason } : {}) }),
  confirmWeight: (id: string, lineId: string, reason: string) => call<void>('POST', `/orders/${id}/lines/${lineId}/confirm-weight`, { reason }),
  agreeCount: (id: string, lineId: string, accept: 'actual' | 'ordered' | 'recut', note: string) => call<void>('POST', `/orders/${id}/lines/${lineId}/agree-count`, { accept, note }),
  sheetBatches: (signal?: AbortSignal, f?: { productId: string; w: string; l: string }) =>
    call<SheetBatchView[]>('GET', f ? `/sheet-batches?${new URLSearchParams(f)}` : '/sheet-batches', undefined, signal),
  requestCredit: (id: string) => call<{ credit: 'approved' | 'requested' }>('POST', `/orders/${id}/credit`),
  decideCredit: (id: string, approve: boolean, days: number | null, note: string | null) => call<void>('POST', `/orders/${id}/credit/decide`, { approve, days, note }),
  // ---------- Финансы (Шаг 8) ----------
  financeClients: (q: string, signal?: AbortSignal) => call<ClientMoneyRow[]>('GET', `/finance/clients?q=${encodeURIComponent(q)}`, undefined, signal),
  financeClient: (id: string, signal?: AbortSignal) => call<ClientFinance>('GET', `/finance/clients/${id}`, undefined, signal),
  receivePayment: (body: { clientId: string; amount: number; method: PaymentMethod; note: string | null; idempotencyKey: string }) => call<PaymentResult>('POST', '/finance/payments', body),
  cancelPayment: (id: string, reason: string) => call<void>('POST', `/finance/payments/${id}/cancel`, { reason }),
  dayPayments: (signal?: AbortSignal) => call<DayPayments>('GET', '/finance/payments', undefined, signal),
  requestRefund: (body: { clientId: string; amount: number; method: PaymentMethod; reason: string; idempotencyKey: string }) => call<{ id: string; number: string }>('POST', '/finance/refunds', body),
  decideRefund: (id: string, approve: boolean, note: string | null) => call<void>('POST', `/finance/refunds/${id}/decide`, { approve, note }),
  payRefund: (id: string, method: PaymentMethod | null) => call<void>('POST', `/finance/refunds/${id}/pay`, { method }),
  cancelRefund: (id: string, reason: string) => call<void>('POST', `/finance/refunds/${id}/cancel`, { reason }),
  reverseRefund: (id: string, reason: string) => call<void>('POST', `/finance/refunds/${id}/reverse`, { reason }),
  setCredit: (clientId: string, limit: number, days: number) => call<void>('PUT', `/finance/clients/${clientId}/credit`, { limit, days }),
  financeAttention: (signal?: AbortSignal) => call<FinanceAttention>('GET', '/finance/attention', undefined, signal),
  decidePrice: (id: string, approve: boolean, note: string | null) => call<void>('POST', `/orders/${id}/approval`, { approve, note }),
  requestChange: (id: string, reason: string) => call<void>('POST', `/orders/${id}/change-request`, { reason }),
  decideChange: (id: string, decision: 'return' | 'cancel' | 'reject', note: string | null) =>
    call<void>('POST', `/orders/${id}/change-request/decide`, { decision, note }),
  extendOrder: (id: string, days: number) => call<void>('POST', `/orders/${id}/extend`, { days }),
  ordersToIssue: (signal?: AbortSignal) => call<IssueOrder[]>('GET', '/orders/issue', undefined, signal),
  swapUnit: (id: string, lineId: string, fromUnitId: string, toUnitId: string) =>
    call<void>('POST', `/orders/${id}/lines/${lineId}/swap`, { fromUnitId, toUnitId }),
  corrections: (status: 'awaiting' | 'done', signal?: AbortSignal) =>
    call<CorrectionView[]>('GET', `/stock/corrections?status=${status}`, undefined, signal),
  requestCorrection: (body: { unitId: string; newKg: string; reason: string; kind: CorrectionKind }) => call<{ id: string }>('POST', '/stock/corrections', body),
  decideCorrection: (id: string, confirm: boolean, note: string | null) =>
    call<void>('POST', `/stock/corrections/${id}/decide`, { confirm, note }),

  // ---------- Шаг 9 «Управление» ----------
  settings: (signal?: AbortSignal) => call<AppSettingsView>('GET', '/settings', undefined, signal),
  saveSettings: (patch: Partial<Pick<AppSettingsView, 'company' | 'sheetCountTolerance' | 'reminderTemplates' | 'reserveDaysDefault' | 'paymentReminderDays'>>) =>
    call<AppSettingsView>('PUT', '/settings', patch),
  publicSettings: (signal?: AbortSignal) => call<PublicSettings>('GET', '/settings/public', undefined, signal),
  delegations: (signal?: AbortSignal) => call<DelegationView[]>('GET', '/delegations', undefined, signal),
  delegationCandidates: (signal?: AbortSignal) => call<Array<{ id: string; fullName: string; role: Role }>>('GET', '/delegations/candidates', undefined, signal),
  assignDelegation: (body: { userId: string; startsAt: string; endsAt: string; note: string | null }) => call<{ id: string }>('POST', '/delegations', body),
  revokeDelegation: (id: string, reason: string) => call<void>('POST', `/delegations/${id}/revoke`, { reason }),
  waybills: (params: { status: 'open' | 'issued' | 'all'; clientId?: string; orderId?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ status: params.status, ...(params.clientId ? { clientId: params.clientId } : {}), ...(params.orderId ? { orderId: params.orderId } : {}) });
    return call<WaybillRow[]>('GET', `/waybills?${qs}`, undefined, signal);
  },
  waybill: (id: string, signal?: AbortSignal) => call<WaybillView>('GET', `/waybills/${id}`, undefined, signal),
  waybillAttention: (signal?: AbortSignal) => call<DocsAttention>('GET', '/waybills/attention', undefined, signal),
  createWaybill: (body: { lineIds: string[]; driver: { driverId: string | null; name: string; phone: string; plate: string }; note: string | null; idempotencyKey: string }) =>
    call<WaybillCreated>('POST', '/waybills', body),
  issueWaybill: (id: string) => call<void>('POST', `/waybills/${id}/issue`, { signedCopy: true }),
  returnWaybill: (id: string, kind: ReturnKind, note: string | null) => call<void>('POST', `/waybills/${id}/return`, { kind, note }),
  cancelWaybill: (id: string, reason: string) => call<void>('POST', `/waybills/${id}/cancel`, { reason }),
  correctWaybill: (id: string, body: { name: string; phone: string; plate: string; note: string | null; reason: string }) =>
    call<{ id: string; number: string }>('POST', `/waybills/${id}/corrections`, body),
  decideWaybillCorrection: (cid: string, approve: boolean, note: string | null) => call<void>('POST', `/waybills/corrections/${cid}/decide`, { approve, note }),
  closeOrder: (id: string, reason: string) => call<{ state: 'closed' | 'requested' | 'closing' }>('POST', `/orders/${id}/close`, { reason }),
  finishClose: (id: string) => call<void>('POST', `/orders/${id}/close/finish`),
  decideClose: (id: string, approve: boolean, note: string | null) => call<void>('POST', `/orders/${id}/close/decide`, { approve, note }),
  reviewPricing: (id: string, reason: string) => call<void>('POST', `/orders/${id}/pricing-review`, { reason }),
  weighBatch: (id: string, weightKg: string) => call<void>('POST', `/sheet-batches/${id}/weight`, { weightKg }),
  invoices: (params: { clientId?: string; orderId?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ ...(params.clientId ? { clientId: params.clientId } : {}), ...(params.orderId ? { orderId: params.orderId } : {}) });
    return call<InvoiceRow[]>('GET', `/invoices?${qs}`, undefined, signal);
  },
  invoice: (id: string, version?: number, signal?: AbortSignal) => call<InvoiceView>('GET', `/invoices/${id}${version ? `?version=${version}` : ''}`, undefined, signal),
  createInvoice: (orderIds: string[], idempotencyKey: string) => call<InvoiceCreated>('POST', '/invoices', { orderIds, idempotencyKey }),
  cancelInvoice: (id: string, reason: string) => call<void>('POST', `/invoices/${id}/cancel`, { reason }),
  cancelPreview: (id: string, signal?: AbortSignal) => call<CancelPreview>('GET', `/finance/payments/${id}/cancel-preview`, undefined, signal),
  report: (kind: ReportKind, qs: string, signal?: AbortSignal) => call<ReportView>('GET', `/reports/${kind}?${qs}`, undefined, signal),
  debtors: (params: { managerId?: string; overdueOnly?: boolean }, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ ...(params.managerId ? { managerId: params.managerId } : {}), ...(params.overdueOnly ? { overdueOnly: '1' } : {}) });
    return call<DebtorRow[]>('GET', `/reports/debtors?${qs}`, undefined, signal);
  },
  reminderDraft: (clientId: string, signal?: AbortSignal) => call<ReminderDraft>('GET', `/reminders/draft?clientId=${clientId}`, undefined, signal),
  openReminder: (body: { clientId: string; contactId: string | null; locale: 'ru' | 'uz'; text: string }) => call<{ url: string; id: number }>('POST', '/reminders', body),
  reminders: (clientId: string, signal?: AbortSignal) => call<ReminderView[]>('GET', `/reminders?clientId=${clientId}`, undefined, signal),
  backups: (signal?: AbortSignal) => call<BackupsOverview>('GET', '/backups', undefined, signal),
  makeBackup: () => call<BackupView>('POST', '/backups'),
  verifyBackup: (id: string) => call<BackupView>('POST', `/backups/${id}/verify`),
  backupSettings: (body: { mirrorDir: string; keep: number }) => call<BackupsOverview>('PUT', '/backups/settings', body),
};

/** Адрес PDF документа: открывается в новой вкладке для печати (У9-1). */
export const pdfUrl = (path: string, lang: 'ru' | 'uz-Latn') => `/api${path}?lang=${lang}`;

export interface MassChangeBody {
  category: Category;
  manufacturerId?: string;
  typeId?: string;
  densityGsm?: number;
  itemIds?: string[];
  mode: 'percent' | 'price';
  value: string | number;
  /** Какая цена меняется (ВР-4). */
  target?: 'plain' | 'cut';
}

export interface ClientFields {
  name: string;
  phone: string;
  inn: string | null;
  address: string | null;
}
export interface ContactFields {
  fullName: string;
  position: string | null;
  phone: string | null;
  roles: ContactRole[];
  branchId: string | null;
}
export interface DriverFields {
  fullName: string;
  phone: string | null;
  vehiclePlate: string | null;
}

export type OrdersTab = 'active' | 'ready' | 'done' | 'cancelled' | 'all';

/** Позиция заказа для сохранения. */
export interface LineBody {
  id?: string | null;
  kind: LineKind;
  productId: string;
  formatId: string;
  unitIds?: string[] | null;
  count?: number | null;
  sheetWidthCm?: string | null;
  sheetLengthCm?: string | null;
  sheets?: number | null;
  batchIds?: string[] | null;
  discount: number;
}
export interface OrderBody {
  urgent: boolean;
  note: string | null;
  reserveDays: number;
  lines: LineBody[];
}

/** Заказ к выдаче — для склада, без денег. */
export interface IssueOrder {
  id: string;
  number: string;
  status: 'ready' | 'partially_issued';
  urgent: boolean;
  clientName: string;
  managerName: string | null;
  issueAllowed: boolean;
  wholeOnly: boolean;
  /** Позиции в действующей накладной (У9-19). */
  inWaybill: string[];
  lines: Array<{
    id: string;
    kind: LineKind;
    label: string;
    format: string;
    units: Array<{ id: string; number: string; weightKg: string; state: string }>;
    sheet: string | null;
    sheets: number | null;
    weightKg: string | null;
    state: 'open' | 'issued' | 'cancelled';
    productId: string;
    formatId: string;
  }>;
}
